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
const FILEHOLD_ENDPOINT: &str = "AddFileHoldDocument";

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

/// Staff name and work area for a training plan. Doc name is not requested.
pub(crate) async fn enrich_staff_sidecar(sidecar: &mut ReviewSidecar) {
    if sidecar.template_id.as_deref() != Some("hr-trainingplan") {
        return;
    }
    let Some(staff_id) =
        sidecar_value(sidecar, "staff_id").filter(|value| template::is_swp_lookup_key(value))
    else {
        return;
    };
    let Some(config) = load_config() else {
        tracing::warn!("Staff lookup is not configured");
        return;
    };
    if config.token.is_empty() {
        tracing::warn!("Staff lookup is not configured");
        return;
    }
    match post_lookup(
        &config,
        &config.staff_endpoint,
        &serde_json::json!({ "EmployeeNumber": staff_id }),
    ) {
        Ok(payload) => match parse_staff_details(&payload) {
            Some((employee_name, work_area)) => {
                template::apply_swp_lookup(
                    sidecar,
                    None,
                    employee_name.as_deref(),
                    work_area.as_deref(),
                );
            }
            None => tracing::warn!("Staff lookup failed"),
        },
        Err(reason) => tracing::warn!("Staff lookup failed: {reason}"),
    }
}

const BOLT_BAG_ENDPOINT: &str = "GetBoltBagParts";

/// Part details for a production job card, from GetBoltBagParts.
///
/// The request is the job number. The data-object key is stored as `part_code`
/// and its `des` as `part_description`. A code already on the sidecar is
/// replaced by that response. A failed lookup leaves the code empty and keeps
/// the card in review.
pub(crate) async fn enrich_production_sidecar(sidecar: &mut ReviewSidecar) {
    if sidecar.template_id.as_deref() != Some("Production_jobcard") {
        return;
    }
    template::apply_part_code(sidecar, None);
    template::apply_part_description(sidecar, None);
    let Some(job_number) =
        sidecar_value(sidecar, "job_number").filter(|value| is_job_number(value))
    else {
        return;
    };
    let Some(config) = load_config() else {
        tracing::warn!("Production part lookup is not configured");
        return;
    };
    if config.token.is_empty() {
        tracing::warn!("Production part lookup is not configured");
        return;
    }
    match post_lookup_text(
        &config,
        BOLT_BAG_ENDPOINT,
        &serde_json::json!({ "JobcardNumber": job_number }),
    ) {
        Ok(raw) => {
            let snippet = response_snippet(&raw, &config.token);
            tracing::info!("GetBoltBagParts response: {snippet}");
            match serde_json::from_str::<Value>(&raw) {
                Ok(payload) => match parse_bolt_bag_part_code(&payload) {
                    Some(code) => {
                        template::apply_part_code(sidecar, Some(&code));
                        if let Some(description) = description_for_part_code(&payload, &code) {
                            template::apply_part_description(sidecar, Some(&description));
                        }
                    }
                    None => tracing::warn!("Production part lookup returned nothing usable"),
                },
                Err(_) => tracing::warn!("Production part lookup returned an unreadable response"),
            }
        }
        Err(reason) => tracing::warn!("Production part lookup failed: {reason}"),
    }
}

/// Description for a stock cycle count, from the same GetBoltBagParts lookup.
///
/// The request is the part code already read from the page. A failed lookup
/// leaves `part_description` empty and does not clear `part_code` or change
/// match status, so the document still processes.
pub(crate) async fn enrich_stock_cycle_sidecar(sidecar: &mut ReviewSidecar) {
    if sidecar.template_id.as_deref() != Some("Production_stockcycle") {
        return;
    }
    let Some(part_code) =
        sidecar_value(sidecar, "part_code").filter(|value| usable_part_code(value))
    else {
        template::apply_part_description(sidecar, None);
        return;
    };
    template::apply_part_description(sidecar, None);
    let Some(config) = load_config() else {
        tracing::warn!("Stock cycle part lookup is not configured");
        return;
    };
    if config.token.is_empty() {
        tracing::warn!("Stock cycle part lookup is not configured");
        return;
    }
    match post_lookup_text(
        &config,
        BOLT_BAG_ENDPOINT,
        &serde_json::json!({ "PartCode": part_code }),
    ) {
        Ok(raw) => {
            let snippet = response_snippet(&raw, &config.token);
            tracing::info!("GetBoltBagParts response: {snippet}");
            match serde_json::from_str::<Value>(&raw) {
                Ok(payload) => {
                    if let Some(description) = stock_cycle_description(&payload, &part_code) {
                        template::apply_part_description(sidecar, Some(&description));
                    }
                }
                Err(_) => tracing::warn!("Stock cycle part lookup returned an unreadable response"),
            }
        }
        Err(reason) => tracing::warn!("Stock cycle part lookup failed: {reason}"),
    }
}

/// Description for a cycle-count part code. The job-card object key wins.
/// A direct `des` or `Description` on the data object is used when the key is absent.
pub(crate) fn stock_cycle_description(payload: &Value, part_code: &str) -> Option<String> {
    if let Some(description) = description_for_part_code(payload, part_code) {
        return Some(description);
    }
    let obj = payload.as_object()?;
    if let Some(status) = obj.get("status").and_then(Value::as_str) {
        if !status.eq_ignore_ascii_case("ok") {
            return None;
        }
    }
    let data = obj.get("data").unwrap_or(payload);
    value_description(data).or_else(|| {
        data.as_object()?
            .get("Description")
            .and_then(Value::as_str)
            .and_then(clean_api_text)
    })
}

fn is_job_number(value: &str) -> bool {
    let text = value.trim();
    (6..=8).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn response_snippet(raw: &str, token: &str) -> String {
    let cleaned = if token.is_empty() {
        raw.to_string()
    } else {
        raw.replace(token, "[redacted]")
    };
    cleaned.chars().take(500).collect()
}

/// The bolt-bag payload is an object keyed by part code.
/// `{"status":"ok","data":{"4AHTRA0980L":{"des":"...","parts":[...]}}}` stores `4AHTRA0980L`.
pub(crate) fn parse_bolt_bag_part_code(payload: &Value) -> Option<String> {
    let obj = payload.as_object()?;
    if let Some(status) = obj.get("status").and_then(Value::as_str) {
        if !status.eq_ignore_ascii_case("ok") {
            return None;
        }
    }
    let data = obj.get("data").unwrap_or(payload);
    if let Some(map) = data.as_object() {
        let mut codes: Vec<&str> = map
            .keys()
            .map(String::as_str)
            .filter(|key| usable_part_code(key))
            .collect();
        codes.sort_unstable();
        if codes.len() == 1 {
            return Some(codes[0].to_string());
        }
        if let Some(named) = named_part_code(map) {
            return Some(named);
        }
        if codes.len() > 1 {
            return Some(codes.join(";"));
        }
    }
    None
}

fn usable_part_code(value: &str) -> bool {
    let text = value.trim();
    (2..=40).contains(&text.len())
        && text
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        && text.chars().any(|ch| ch.is_ascii_alphabetic())
        && text.chars().any(|ch| ch.is_ascii_digit())
}

fn named_part_code(map: &Map<String, Value>) -> Option<String> {
    for name in [
        "PartCode",
        "partCode",
        "PartNumber",
        "part_number",
        "Part Code",
    ] {
        if let Some(value) = map.get(name).and_then(Value::as_str) {
            let text = value.trim();
            if usable_part_code(text) {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// Description for one part code inside a GetBoltBagParts payload.
/// The kit key's `des` wins. A component `ic` is used when the code is that item.
pub(crate) fn description_for_part_code(payload: &Value, part_code: &str) -> Option<String> {
    let wanted = part_code.trim();
    if !usable_part_code(wanted) {
        return None;
    }
    let obj = payload.as_object()?;
    if let Some(status) = obj.get("status").and_then(Value::as_str) {
        if !status.eq_ignore_ascii_case("ok") {
            return None;
        }
    }
    let data = obj.get("data").unwrap_or(payload);
    let map = data.as_object()?;
    for (key, value) in map {
        if key.eq_ignore_ascii_case(wanted) {
            if let Some(description) = value_description(value) {
                return Some(description);
            }
        }
    }
    for value in map.values() {
        let Some(parts) = value
            .as_object()
            .and_then(|record| record.get("parts"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for part in parts {
            let Some(record) = part.as_object() else {
                continue;
            };
            let ic = record
                .get("ic")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if ic.eq_ignore_ascii_case(wanted) {
                if let Some(description) = record
                    .get("des")
                    .and_then(Value::as_str)
                    .and_then(clean_api_text)
                {
                    return Some(description);
                }
            }
        }
    }
    None
}

fn value_description(value: &Value) -> Option<String> {
    value
        .as_object()
        .and_then(|record| record.get("des"))
        .and_then(Value::as_str)
        .and_then(clean_api_text)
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
    let raw = post_lookup_text(config, endpoint, body)?;
    serde_json::from_str(&raw).map_err(|_| "SWP lookup returned an unreadable response".to_string())
}

fn post_lookup_text(config: &SwpApiConfig, endpoint: &str, body: &Value) -> Result<String, String> {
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
    String::from_utf8(bytes).map_err(|_| "SWP lookup returned an unreadable response".to_string())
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

pub(crate) async fn upload_filehold_document(
    pdf_path: &Path,
    template: &crate::template::Template,
    sidecar: &crate::template::ReviewSidecar,
) -> Result<(), String> {
    let parts = crate::template::prepare_filehold(template, sidecar)?;
    let config = load_config().ok_or_else(|| "FileHold upload is not configured".to_string())?;
    if config.token.is_empty() {
        return Err("FileHold upload is not configured".to_string());
    }
    let url = endpoint_url(&config.base_url, FILEHOLD_ENDPOINT)
        .ok_or_else(|| "FileHold upload is not configured".to_string())?;
    if url.contains(&config.token) {
        return Err("FileHold upload is not configured".to_string());
    }
    let pdf = tokio::fs::read(pdf_path)
        .await
        .map_err(|_| "FileHold upload failed".to_string())?;
    if pdf.is_empty() {
        return Err("FileHold upload failed".to_string());
    }
    let fields = filehold_fields(&parts);
    let boundary = multipart_boundary(&pdf, &fields);
    let body = multipart_body(&boundary, &fields, &parts.archive_name, &pdf);
    let (header_path, body_path, out_path) = private_paths();
    let _guard = PrivateFiles(vec![
        header_path.clone(),
        body_path.clone(),
        out_path.clone(),
    ]);
    write_private(&header_path, &upload_header_bytes(&config.token, &boundary))
        .map_err(|_| "FileHold upload failed".to_string())?;
    write_private(&body_path, &body).map_err(|_| "FileHold upload failed".to_string())?;
    let args = upload_curl_args(&url, &header_path, &body_path, &out_path);
    // curl blocks until FileHold answers or the 60s limit. Keep that off the
    // runtime so an intake poll can proceed while this call waits.
    let output = tokio::task::spawn_blocking(move || {
        Command::new("curl")
            .args(args)
            .stdin(Stdio::null())
            .output()
    })
    .await
    .map_err(|_| "FileHold upload failed".to_string())?
    .map_err(|_| "FileHold upload failed".to_string())?;
    if output.status.code() == Some(28) {
        return Err("FileHold upload timed out".to_string());
    }
    if !output.status.success() {
        return Err("FileHold upload failed".to_string());
    }
    let code =
        String::from_utf8(output.stdout).map_err(|_| "FileHold upload failed".to_string())?;
    let bytes = std::fs::read(&out_path).unwrap_or_default();
    if let Some(message) = filehold_failure(code.trim(), &bytes, &config.token) {
        return Err(message);
    }
    Ok(())
}

fn filehold_fields(parts: &crate::template::FileHoldParts) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("folderPath", parts.folder_path.clone()),
        ("schemaName", parts.schema_name.clone()),
        ("documentName", parts.document_name.clone()),
    ];
    if let Some(metadata) = &parts.metadata {
        if !metadata.is_empty() {
            fields.push(("metadata", metadata.clone()));
        }
    }
    fields
}

fn multipart_boundary(pdf: &[u8], fields: &[(&str, String)]) -> String {
    let stamp = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    for n in 0..8u64 {
        let boundary = format!("tmscan{stamp}x{n}{:x}", std::process::id());
        let needle = boundary.as_bytes();
        let in_pdf = pdf.windows(needle.len()).any(|window| window == needle);
        let in_fields = fields.iter().any(|(_, value)| value.contains(&boundary));
        if !in_pdf && !in_fields {
            return boundary;
        }
    }
    format!("tmscan{stamp}{:x}", std::process::id())
}

fn multipart_body(
    boundary: &str,
    fields: &[(&str, String)],
    filename: &str,
    pdf: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(pdf.len() + 512);
    for (name, value) in fields {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!(
                "Content-Disposition: form-data; name={}\r\n\r\n",
                quoted_param(name)
            )
            .as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename={}\r\nContent-Type: application/pdf\r\n\r\n",
            quoted_param(filename)
        )
        .as_bytes(),
    );
    body.extend_from_slice(pdf);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

fn quoted_param(value: &str) -> String {
    let mut out = String::from("\"");
    for ch in value.chars() {
        if ch == '\r' || ch == '\n' {
            continue;
        }
        if ch == '"' || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

fn upload_header_bytes(token: &str, boundary: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(token.len() + boundary.len() + 96);
    bytes.extend_from_slice(b"X-Api-Key: ");
    bytes.extend_from_slice(token.as_bytes());
    bytes.extend_from_slice(
        b"\nAccept: application/json\nContent-Type: multipart/form-data; boundary=",
    );
    bytes.extend_from_slice(boundary.as_bytes());
    bytes.extend_from_slice(b"\n");
    bytes
}

fn upload_curl_args(url: &str, header: &Path, body: &Path, output: &Path) -> Vec<String> {
    vec![
        "--silent".to_string(),
        "--show-error".to_string(),
        "--max-time".to_string(),
        "60".to_string(),
        "--connect-timeout".to_string(),
        "10".to_string(),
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

fn http_success(code: &str) -> bool {
    matches!(code.parse::<u16>(), Ok(status) if (200..300).contains(&status))
}

fn filehold_failure(code: &str, body: &[u8], token: &str) -> Option<String> {
    let parsed = if body.len() > MAX_BODY {
        None
    } else {
        serde_json::from_slice::<Value>(body).ok()
    };
    let message = parsed
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|obj| json_message(obj, token));
    let failure = if http_success(code) {
        let Some(obj) = parsed.as_ref().and_then(Value::as_object) else {
            return None;
        };
        match obj.get("status").and_then(Value::as_str) {
            Some("ok") | None => return None,
            Some(status) => Some(
                message
                    .or_else(|| clean_public_message(status, token))
                    .unwrap_or_else(|| "FileHold upload was refused".to_string()),
            ),
        }
    } else if let Some(message) = message {
        Some(message)
    } else if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(format!("FileHold upload failed (HTTP {code})"))
    } else {
        Some("FileHold upload failed".to_string())
    };
    if failure.is_some() {
        let snippet = filehold_body_snippet(body, token);
        tracing::error!("FileHold response HTTP {code}: {snippet}");
    }
    failure
}

fn json_message(obj: &Map<String, Value>, token: &str) -> Option<String> {
    for key in [
        "message", "error", "Message", "title", "Error", "detail", "Detail", "Title",
    ] {
        if let Some(clean) = obj
            .get(key)
            .and_then(Value::as_str)
            .and_then(|text| clean_public_message(text, token))
        {
            return Some(clean);
        }
    }
    let Some(data) = obj.get("data") else {
        return None;
    };
    if let Some(text) = data.as_str() {
        return clean_public_message(text, token);
    }
    let Some(nested) = data.as_object() else {
        return None;
    };
    for key in ["message", "error"] {
        if let Some(clean) = nested
            .get(key)
            .and_then(Value::as_str)
            .and_then(|text| clean_public_message(text, token))
        {
            return Some(clean);
        }
    }
    None
}

fn clean_public_message(text: &str, token: &str) -> Option<String> {
    let out = public_text(text, token, 240);
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Response text safe to write to the server log. The API token is removed
/// before the 500-character cap so a token that straddles the cut is not kept.
fn filehold_body_snippet(body: &[u8], token: &str) -> String {
    let text = String::from_utf8_lossy(body);
    let snippet = public_text(&text, token, 500);
    if !token.is_empty() && snippet.contains(token) {
        return String::new();
    }
    snippet
}

fn public_text(text: &str, token: &str, limit: usize) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if !ch.is_control() {
            out.push(ch);
        }
    }
    if !token.is_empty() {
        out = out.replace(token, "");
    }
    out.trim().chars().take(limit).collect()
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
    fn bolt_bag_part_code_is_the_data_object_key() {
        let payload = serde_json::json!({
            "status": "ok",
            "data": {
                "4AHTRA0980L": {
                    "des": "HB TR ang 980[1021.8]6.36 L",
                    "expectedKitCount": 350,
                    "parts": [{"ic": "40AHTRA0980", "qty": 350, "des": "HB TR ang"}]
                }
            }
        });
        assert_eq!(
            parse_bolt_bag_part_code(&payload).as_deref(),
            Some("4AHTRA0980L")
        );
        assert_eq!(
            description_for_part_code(&payload, "4AHTRA0980L").as_deref(),
            Some("HB TR ang 980[1021.8]6.36 L")
        );
        assert_eq!(
            description_for_part_code(&payload, "40ahtra0980").as_deref(),
            Some("HB TR ang")
        );
        assert_eq!(description_for_part_code(&payload, "4AHTRA0980R"), None);
        let empty = serde_json::json!({"status": "ok", "data": {}});
        assert_eq!(parse_bolt_bag_part_code(&empty), None);
        let failed = serde_json::json!({"status": "error", "data": {"4AHTRA0980L": {}}});
        assert_eq!(parse_bolt_bag_part_code(&failed), None);
        let named = serde_json::json!({"status": "ok", "data": {"PartCode": "3LP1"}});
        assert_eq!(parse_bolt_bag_part_code(&named).as_deref(), Some("3LP1"));
    }

    #[test]
    fn stock_cycle_description_uses_the_bolt_bag_des() {
        let payload = serde_json::json!({
            "status": "ok",
            "data": {
                "4AHTRA0980L": { "des": "HB TR ang 980 L" }
            }
        });
        assert_eq!(
            stock_cycle_description(&payload, "4AHTRA0980L").as_deref(),
            Some("HB TR ang 980 L")
        );
        let direct = serde_json::json!({
            "status": "ok",
            "data": { "des": "Cycle widget" }
        });
        assert_eq!(
            stock_cycle_description(&direct, "4AHTRA0980L").as_deref(),
            Some("Cycle widget")
        );
        let named = serde_json::json!({
            "status": "ok",
            "data": { "Description": "Named widget" }
        });
        assert_eq!(
            stock_cycle_description(&named, "4AHTRA0980L").as_deref(),
            Some("Named widget")
        );
        let failed = serde_json::json!({"status": "error", "data": {"des": "nope"}});
        assert_eq!(stock_cycle_description(&failed, "4AHTRA0980L"), None);
        assert_eq!(stock_cycle_description(&payload, "OTHER"), None);
    }

    fn cycle_sidecar(part_code: &str) -> ReviewSidecar {
        let mut fields = std::collections::BTreeMap::new();
        fields.insert(
            "part_code".to_string(),
            crate::template::ExtractedField {
                value: Some(part_code.to_string()),
                confidence: 1.0,
            },
        );
        fields.insert(
            "part_description".to_string(),
            crate::template::ExtractedField {
                value: Some("stale".to_string()),
                confidence: 1.0,
            },
        );
        ReviewSidecar {
            template_id: Some("Production_stockcycle".into()),
            status: "matched".into(),
            ocr_preview: String::new(),
            fields,
            overall_confidence: 1.0,
            source_file: "cycle.pdf".into(),
            processed_at: String::new(),
            extraction_method: "text-layer".into(),
            ocr_boxes: vec![],
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        }
    }

    #[tokio::test]
    async fn stock_cycle_lookup_skips_other_templates_and_an_unusable_code() {
        let mut job = cycle_sidecar("4AHTRA0980L");
        job.template_id = Some("Production_jobcard".into());
        enrich_stock_cycle_sidecar(&mut job).await;
        assert_eq!(
            job.fields["part_description"].value.as_deref(),
            Some("stale")
        );
        assert_eq!(
            job.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980L")
        );
        assert_eq!(job.status, "matched");

        let mut short = cycle_sidecar("AB");
        enrich_stock_cycle_sidecar(&mut short).await;
        assert!(short.fields.get("part_description").is_none());
        assert_eq!(short.fields["part_code"].value.as_deref(), Some("AB"));
        assert_eq!(short.status, "matched");
        assert!((short.overall_confidence - 1.0).abs() < f64::EPSILON);
    }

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
        let boundary = "tmscanboundary";
        let fields = vec![
            (
                "folderPath",
                "Human Resources/Scanned Personnel Records/4130".to_string(),
            ),
            ("schemaName", "HR-WHS".to_string()),
            ("documentName", "4130-Procedure-07122026".to_string()),
            ("metadata", "{\"Employee Number\":\"4130\"}".to_string()),
        ];
        let pdf = b"%PDF-1.4\n";
        let upload_header = std::env::temp_dir().join(format!(
            "tm-scan-fh-test-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _upload_guard = PrivateFiles(vec![upload_header.clone()]);
        write_private(&upload_header, &upload_header_bytes(token, boundary)).unwrap();
        let upload_args = upload_curl_args(
            "https://apps.example/AddFileHoldDocument",
            &upload_header,
            Path::new("/tmp/body"),
            Path::new("/tmp/out"),
        );
        let upload_joined = upload_args.join("\n");
        assert!(!upload_joined.contains(token));
        assert!(upload_joined.contains("60"));
        assert!(upload_args.iter().any(|arg| arg == "POST"));
        let body = multipart_body(boundary, &fields, "4130-Procedure-07122026.pdf", pdf);
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"folderPath\""));
        assert!(text.contains("Human Resources/Scanned Personnel Records/4130"));
        assert!(text.contains("name=\"schemaName\""));
        assert!(text.contains("name=\"documentName\""));
        assert!(text.contains("name=\"metadata\""));
        assert!(text.contains("name=\"file\"; filename=\"4130-Procedure-07122026.pdf\""));
        assert!(text.contains("%PDF-1.4"));
        assert!(!text.contains(token));
        assert!(filehold_failure("200", br#"{"status":"ok"}"#, token).is_none());
        assert_eq!(
            filehold_failure(
                "200",
                br#"{"status":"refused","message":"bad super-secret-token"}"#,
                token
            )
            .as_deref(),
            Some("bad")
        );
        assert_eq!(
            filehold_failure(
                "200",
                br#"{"status":"refused","message":"super-secret-token"}"#,
                token
            )
            .as_deref(),
            Some("refused")
        );
        assert_eq!(
            filehold_failure("200", br#"{"status":"Folder not found"}"#, token).as_deref(),
            Some("Folder not found")
        );
        assert_eq!(
            filehold_failure(
                "200",
                br#"{"status":"error","data":"Could not create folder 4207"}"#,
                token
            )
            .as_deref(),
            Some("Could not create folder 4207")
        );
        assert_eq!(
            filehold_failure(
                "200",
                br#"{"status":"error","data":{"message":"Could not create folder 4208"}}"#,
                token
            )
            .as_deref(),
            Some("Could not create folder 4208")
        );
        assert_eq!(
            filehold_failure(
                "200",
                br#"{"status":"error","detail":"Folder not found"}"#,
                token
            )
            .as_deref(),
            Some("Folder not found")
        );
        assert_eq!(
            filehold_failure(
                "200",
                format!(r#"{{"status":"{token}"}}"#).as_bytes(),
                token
            )
            .as_deref(),
            Some("FileHold upload was refused")
        );
        assert_eq!(
            filehold_failure(
                "200",
                format!(r#"{{"status":"{token}","data":"{token}"}}"#).as_bytes(),
                token
            )
            .as_deref(),
            Some("FileHold upload was refused")
        );
        assert_eq!(
            filehold_failure(
                "200",
                format!(r#"{{"status":"error","data":"folder {token}"}}"#).as_bytes(),
                token
            )
            .as_deref(),
            Some("folder")
        );
        assert_eq!(
            filehold_failure("500", br#"{"message":"folder missing"}"#, token).as_deref(),
            Some("folder missing")
        );
        assert_eq!(
            filehold_failure("401", b"nope", token).as_deref(),
            Some("FileHold upload failed (HTTP 401)")
        );
        let empty = filehold_failure("200", b"", token);
        assert!(filehold_failure("202", b"", token).is_none());
        assert_eq!(
            filehold_failure("302", b"nope", token).as_deref(),
            Some("FileHold upload failed (HTTP 302)")
        );
        assert!(empty.is_none());
        let omitted = multipart_body(boundary, &fields[..3], "doc.pdf", pdf);
        assert!(!String::from_utf8_lossy(&omitted).contains("name=\"metadata\""));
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

    #[test]
    fn filehold_body_snippet_redacts_the_token_and_strips_controls() {
        let token = "super-secret-token";
        let body = format!("\u{0001}{token}\nkept");
        assert_eq!(filehold_body_snippet(body.as_bytes(), token), "kept");
        assert!(!filehold_body_snippet(body.as_bytes(), token).contains(token));
        let long = format!("{}{token}", "x".repeat(490));
        let snippet = filehold_body_snippet(long.as_bytes(), token);
        assert_eq!(snippet.chars().count(), 490);
        assert!(!snippet.contains(token));
        assert!(!snippet.chars().any(|ch| ch.is_control()));
        let capped = filehold_body_snippet("y".repeat(800).as_bytes(), token);
        assert_eq!(capped.chars().count(), 500);
    }
}
