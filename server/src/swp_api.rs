//! Vision lookups added to an SWP sidecar while it is built.
//!
//! The API token is written to a mode-0600 header file for curl. It is not
//! placed on the command line or in a log line.

use crate::template::{self, ReviewSidecar};
use serde_json::{Map, Value};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BODY: usize = 100_000;
const DEFAULT_BASE: &str = "https://apps.tmhpl.com.au/triplem.web/VisionAppApi";
const DEFAULT_DOC: &str = "GetSWPDocName";
const DEFAULT_STAFF: &str = "ListEmployeeDetail";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct SwpApiConfig {
    base_url: String,
    doc_endpoint: String,
    staff_endpoint: String,
    token: String,
}

struct PrivateFiles(Vec<PathBuf>);

impl Drop for PrivateFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(crate) async fn enrich_swp_sidecar(sidecar: &mut ReviewSidecar) {
    if sidecar.template_id.as_deref() != Some("swp") {
        return;
    }
    let doc_id =
        sidecar_value(sidecar, "doc_id").filter(|value| template::is_swp_lookup_key(value));
    let staff_id =
        sidecar_value(sidecar, "staff_id").filter(|value| template::is_swp_lookup_key(value));
    if doc_id.is_none() && staff_id.is_none() {
        return;
    }
    let Some(config) = load_config() else {
        tracing::warn!("SWP lookup is not configured");
        return;
    };
    if config.token.is_empty() {
        tracing::warn!("SWP lookup is not configured");
        return;
    }

    let doc_name = if let Some(doc_id) = doc_id {
        match post_lookup(
            &config,
            &config.doc_endpoint,
            &serde_json::json!({ "DocID": doc_id }),
        ) {
            Ok(payload) => match parse_doc_name(&payload) {
                Some(name) => Some(name),
                None => {
                    tracing::warn!("SWP doc lookup failed");
                    None
                }
            },
            Err(reason) => {
                tracing::warn!("SWP doc lookup failed: {reason}");
                None
            }
        }
    } else {
        None
    };
    let staff = if let Some(staff_id) = staff_id {
        match post_lookup(
            &config,
            &config.staff_endpoint,
            &serde_json::json!({ "EmployeeNumber": staff_id }),
        ) {
            Ok(payload) => match parse_staff_details(&payload) {
                Some(details) => Some(details),
                None => {
                    tracing::warn!("SWP staff lookup failed");
                    None
                }
            },
            Err(reason) => {
                tracing::warn!("SWP staff lookup failed: {reason}");
                None
            }
        }
    } else {
        None
    };
    let (employee_name, work_area) = staff.unwrap_or((None, None));
    template::apply_swp_lookup(
        sidecar,
        doc_name.as_deref(),
        employee_name.as_deref(),
        work_area.as_deref(),
    );
}

fn sidecar_value(sidecar: &ReviewSidecar, name: &str) -> Option<String> {
    sidecar
        .fields
        .get(name)
        .and_then(|field| field.value.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn default_config() -> SwpApiConfig {
    SwpApiConfig {
        base_url: DEFAULT_BASE.to_string(),
        doc_endpoint: DEFAULT_DOC.to_string(),
        staff_endpoint: DEFAULT_STAFF.to_string(),
        token: String::new(),
    }
}

fn swp_api_path() -> PathBuf {
    if let Ok(path) = std::env::var("TM_SCAN_SWP_API") {
        if !path.trim().is_empty() {
            return PathBuf::from(path);
        }
    }
    if let Ok(config) = std::env::var("TM_SCAN_CONFIG") {
        let config_path = Path::new(&config);
        if let Some(parent) = config_path.parent() {
            if !parent.as_os_str().is_empty() {
                return parent.join("swp-api.json");
            }
        }
    }
    PathBuf::from("swp-api.json")
}

fn usable_token(token: &str) -> bool {
    !token.trim().is_empty() && token.len() <= 500 && !token.chars().any(|ch| ch.is_control())
}

fn load_config() -> Option<SwpApiConfig> {
    let path = swp_api_path();
    let mut config = match std::fs::read_to_string(&path) {
        Ok(text) => match parse_stored_config(&text) {
            Some(config) => config,
            None => {
                tracing::warn!("SWP settings could not be read");
                default_config()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => default_config(),
        Err(_) => {
            tracing::warn!("SWP settings could not be read");
            default_config()
        }
    };
    if let Ok(token) = std::env::var("TM_SCAN_SWP_API_TOKEN") {
        if usable_token(&token) {
            config.token = token;
        }
    }
    if !valid_base_url(&config.base_url)
        || !valid_endpoint(&config.doc_endpoint)
        || !valid_endpoint(&config.staff_endpoint)
    {
        tracing::warn!("SWP settings could not be read");
        return None;
    }
    Some(config)
}

fn parse_stored_config(text: &str) -> Option<SwpApiConfig> {
    let value: Value = serde_json::from_str(text).ok()?;
    let obj = value.as_object()?;
    let base_url = obj
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_BASE)
        .trim()
        .trim_end_matches('/')
        .to_string();
    let doc_endpoint = obj
        .get("docEndpoint")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_DOC)
        .trim()
        .to_string();
    let staff_endpoint = obj
        .get("staffEndpoint")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_STAFF)
        .trim()
        .to_string();
    let token = obj.get("token").and_then(Value::as_str).unwrap_or("");
    if !token.is_empty() && !usable_token(token) {
        return None;
    }
    Some(SwpApiConfig {
        base_url,
        doc_endpoint,
        staff_endpoint,
        token: token.to_string(),
    })
}

fn valid_base_url(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 300
        || value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    let rest = if let Some(rest) = value.strip_prefix("https://") {
        rest
    } else if let Some(rest) = value.strip_prefix("http://") {
        rest
    } else {
        return false;
    };
    !rest.is_empty()
        && !rest.contains('@')
        && !rest.contains('?')
        && !rest.contains('#')
        && !rest.contains('\\')
}

fn valid_endpoint(value: &str) -> bool {
    let mut chars = value.bytes();
    match chars.next() {
        Some(byte) if byte.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    (1..=80).contains(&value.len())
        && chars.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn endpoint_url(base: &str, endpoint: &str) -> Option<String> {
    if !valid_base_url(base) || !valid_endpoint(endpoint) {
        return None;
    }
    Some(format!("{}/{}", base.trim_end_matches('/'), endpoint))
}

fn post_lookup(config: &SwpApiConfig, endpoint: &str, body: &Value) -> Result<Value, String> {
    let url =
        endpoint_url(&config.base_url, endpoint).ok_or_else(|| "SWP lookup failed".to_string())?;
    let body_bytes = serde_json::to_vec(body).map_err(|_| "SWP lookup failed".to_string())?;
    let (header_path, body_path, out_path) = private_paths();
    let _guard = PrivateFiles(vec![
        header_path.clone(),
        body_path.clone(),
        out_path.clone(),
    ]);
    write_private(&header_path, &header_file_bytes(&config.token))
        .map_err(|_| "SWP lookup failed".to_string())?;
    write_private(&body_path, &body_bytes).map_err(|_| "SWP lookup failed".to_string())?;
    let output = Command::new("curl")
        .args(curl_args(&url, &header_path, &body_path, &out_path))
        .stdin(Stdio::null())
        .output()
        .map_err(|_| "SWP lookup failed".to_string())?;
    if output.status.code() == Some(28) {
        return Err("SWP lookup timed out".to_string());
    }
    if !output.status.success() {
        return Err("SWP lookup failed".to_string());
    }
    let code = String::from_utf8(output.stdout).map_err(|_| "SWP lookup failed".to_string())?;
    let code = code.trim();
    if code != "200" {
        if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(format!("SWP lookup failed (HTTP {code})"));
        }
        return Err("SWP lookup failed".to_string());
    }
    let bytes = std::fs::read(&out_path).map_err(|_| "SWP lookup failed".to_string())?;
    if bytes.len() > MAX_BODY {
        return Err("SWP lookup returned an unreadable response".to_string());
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| "SWP lookup returned an unreadable response".to_string())
}

fn private_paths() -> (PathBuf, PathBuf, PathBuf) {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir();
    let stamp = format!("{}-{seq}-{nanos}", std::process::id());
    (
        dir.join(format!("tm-scan-swp-h-{stamp}")),
        dir.join(format!("tm-scan-swp-b-{stamp}")),
        dir.join(format!("tm-scan-swp-o-{stamp}")),
    )
}

fn header_file_bytes(token: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(token.len() + 80);
    bytes.extend_from_slice(b"X-API-Key: ");
    bytes.extend_from_slice(token.as_bytes());
    bytes.extend_from_slice(b"\nContent-Type: application/json\nAccept: application/json\n");
    bytes
}

fn curl_args(url: &str, header: &Path, body: &Path, output: &Path) -> Vec<String> {
    vec![
        "--silent".to_string(),
        "--show-error".to_string(),
        "--max-time".to_string(),
        "5".to_string(),
        "--connect-timeout".to_string(),
        "5".to_string(),
        "--max-redirs".to_string(),
        "0".to_string(),
        "--proto".to_string(),
        "=https,http".to_string(),
        "--proto-redir".to_string(),
        "-all".to_string(),
        "-X".to_string(),
        "POST".to_string(),
        "-H".to_string(),
        format!("@{}", header.display()),
        "--data-binary".to_string(),
        format!("@{}", body.display()),
        "-o".to_string(),
        output.display().to_string(),
        "-w".to_string(),
        "%{http_code}".to_string(),
        url.to_string(),
    ]
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn ok_data(payload: &Value) -> Option<&Map<String, Value>> {
    let obj = payload.as_object()?;
    if obj.get("status")?.as_str()? != "ok" {
        return None;
    }
    obj.get("data")?.as_object()
}

fn clean_api_text(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > 200 || text.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(text.to_string())
}

fn parse_doc_name(payload: &Value) -> Option<String> {
    let data = ok_data(payload)?;
    clean_api_text(data.get("SWPName")?.as_str()?)
}

fn parse_staff_details(payload: &Value) -> Option<(Option<String>, Option<String>)> {
    let data = ok_data(payload)?;
    let employee_name = data
        .get("EmployeeName")
        .and_then(Value::as_str)
        .and_then(clean_api_text);
    let work_area = data
        .get("WorkArea")
        .and_then(Value::as_str)
        .and_then(clean_api_text);
    if employee_name.is_none() && work_area.is_none() {
        return None;
    }
    Some((employee_name, work_area))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn doc_and_staff_payloads_keep_only_the_name_fields() {
        let doc = serde_json::json!({
            "status": "ok",
            "data": { "SWPName": "SWP-PRO - Shuz Tung Mandrel Benders" }
        });
        assert_eq!(
            parse_doc_name(&doc).as_deref(),
            Some("SWP-PRO - Shuz Tung Mandrel Benders")
        );
        let staff = serde_json::json!({
            "status": "ok",
            "data": { "EmployeeName": "Alistar Tovio", "WorkArea": "Steel Proc (PRO)" }
        });
        let (name, area) = parse_staff_details(&staff).unwrap();
        assert_eq!(name.as_deref(), Some("Alistar Tovio"));
        assert_eq!(area.as_deref(), Some("Steel Proc (PRO)"));
        assert!(parse_doc_name(&serde_json::json!({"status": "Missing API Key"})).is_none());
        assert!(parse_staff_details(&serde_json::json!({
            "status": "ok",
            "data": { "EmployeeName": "", "WorkArea": "" }
        }))
        .is_none());
        let area_only = serde_json::json!({
            "status": "ok",
            "data": { "WorkArea": "Steel Proc (PRO)" }
        });
        let (name, area) = parse_staff_details(&area_only).unwrap();
        assert!(name.is_none());
        assert_eq!(area.as_deref(), Some("Steel Proc (PRO)"));
    }

    #[test]
    fn curl_args_carry_the_token_only_in_the_header_file() {
        let token = "super-secret-token";
        let header = std::env::temp_dir().join(format!(
            "tm-scan-swp-test-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _guard = PrivateFiles(vec![header.clone()]);
        write_private(&header, &header_file_bytes(token)).unwrap();
        let mode = std::fs::metadata(&header).unwrap().permissions().mode() & 0o777;
        let args = curl_args(
            "https://apps.example/GetSWPDocName",
            &header,
            Path::new("/tmp/body"),
            Path::new("/tmp/out"),
        );
        let joined = args.join("\n");
        assert!(!joined.contains(token));
        assert!(!args.iter().any(|arg| arg == "-L" || arg == "--location"));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--max-redirs" && pair[1] == "0"));
        assert!(joined.contains(&format!("@{}", header.display())));
        assert_eq!(mode, 0o600);
        let stored = std::fs::read(&header).unwrap();
        assert!(stored
            .windows(token.len())
            .any(|chunk| chunk == token.as_bytes()));
        assert!(endpoint_url("https://user:pass@apps.example", "GetSWPDocName").is_none());
        assert!(endpoint_url("file:///tmp/swp", "GetSWPDocName").is_none());
        assert_eq!(
            endpoint_url(DEFAULT_BASE, DEFAULT_DOC).as_deref(),
            Some("https://apps.tmhpl.com.au/triplem.web/VisionAppApi/GetSWPDocName")
        );
    }

    #[test]
    fn stored_config_reads_the_token_without_logging_it() {
        let token = "file-token-value";
        let text = format!(
            r#"{{"baseUrl":"{DEFAULT_BASE}","docEndpoint":"{DEFAULT_DOC}","staffEndpoint":"{DEFAULT_STAFF}","token":"{token}"}}"#
        );
        let config = parse_stored_config(&text).unwrap();
        assert_eq!(config.token, token);
        assert_eq!(config.doc_endpoint, DEFAULT_DOC);
        let broken = serde_json::json!({ "token": "bad\ntoken" });
        assert!(parse_stored_config(&broken.to_string()).is_none());
    }
}
