export const BREAK_MODES = ['demo', 'worst', 'empty', 'one', 'huge'];

const LONG_OCR = [
  'TRIPLE M - SAFE WORK PROCEDURE ACKNOWLEDGEMENT',
  'Employee: Aleksandra Wiśniewska-Kowalczyk (0042-ALEKSANDRA-WISNIEWSKA-KOWALCZYK)',
  'Contact: bartholomew.fitzgerald@northwind-industries-holdings.example.com',
  'WHS Advisor: Đặng Thị Ngọc Hân | Site: نور الهدى عبد الرحمن',
  'SWPD: 202612119999 | DocID: 9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f',
  'Activity: Structural Welding & High-Risk confined entry verification across Bay 3 and North Crane Gantry.',
  ...Array.from({ length: 18 }, (_, i) => `Checklist item ${i + 1}: Isolation, tagout, atmospheric test, and harness inspection confirmed before shift start.`)
].join('\n');

/** @param {string} folder @param {string} filename */
function makeDetail(folder, row, extra = {}) {
  return {
    ...row,
    template_id: row.template,
    template_name: extra.template_name || '',
    overall_confidence: extra.overall_confidence ?? 0.72,
    extraction_method: extra.extraction_method ?? 'pdf_text',
    source_file: row.filename,
    ocr_preview: extra.ocr_preview ?? '',
    ocr_boxes: [],
    fields: extra.fields ?? [],
    pdfUrl: extra.pdfUrl || `/file?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(row.filename)}`
  };
}

function buildWorstPayload(payload, requestedDoc) {
  const realPdfUrl =
    payload.selected?.pdfUrl ||
    (payload.documents?.[0]?.filename
      ? `/file?folder=${encodeURIComponent(payload.folder)}&name=${encodeURIComponent(payload.documents[0].filename)}`
      : '/file?folder=review&name=missing.pdf');

  const docs = [
    {
      filename: 'Q3-SWP-2026-0419-Structural-Welding-Bay-3-FINAL-(revised)-v12-[approved-by-WHS].pdf',
      template: 'SafeWorkProcedure-HighRiskConstruction-2026',
      status: 'matched_incomplete',
      staff_id: '0042-ALEKSANDRA-WISNIEWSKA-KOWALCZYK',
      doc_id: '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f',
      swpd: '202612119999',
      processed_at: '2025-12-31T23:30:00-08:00',
      _detail: {
        template_name: 'Safe Work Procedure · High-Risk Construction & Welding Compliance Permit',
        overall_confidence: 0.49,
        ocr_preview: LONG_OCR,
        pdfUrl: realPdfUrl,
        fields: [
          { name: 'swpd', value: '202612119999', confidence: 0.96, required: true, anchor: 'SWPD:' },
          { name: 'work_area_classification_code', value: 'Structural Welding Bay 3 — High-Risk Level 4', confidence: 0.8, required: true },
          { name: 'whs_advisor_signoff_name', value: 'Đặng Thị Ngọc Hân', confidence: 0.49, required: true },
          { name: 'employee_name', value: 'Aleksandra Wiśniewska-Kowalczyk', confidence: 0.91, required: true },
          { name: 'contact_email', value: 'bartholomew.fitzgerald@northwind-industries-holdings.example.com', confidence: 0.5, required: false },
          { name: 'site_location_rtl', value: 'نور الهدى عبد الرحمن', confidence: 0.77, required: false },
          { name: 'escaped_markup_literal', value: '<script>alert(1)</script> &amp; **bold**', confidence: 0.35, required: false },
          { name: 'empty_required_note', value: '', confidence: 0, required: true },
          { name: 'nan_confidence_field', value: 'LINE-CHECK-OK', confidence: Number.NaN, required: false },
          { name: 'null_confidence_field', value: 'CONFIRMED', confidence: null, required: false }
        ]
      }
    },
    {
      filename: 'IMG_20250914_183022_HDR_SITE_PERMIT_REVISED_REVISED.PDF',
      template: null,
      status: 'unmatched',
      staff_id: null,
      doc_id: null,
      swpd: null,
      processed_at: '1970-01-01T00:00:00Z',
      _detail: {
        template_name: '',
        overall_confidence: 0,
        ocr_preview: '',
        pdfUrl: '/file?folder=review&name=missing.pdf',
        fields: []
      }
    },
    {
      filename: 'a.pdf',
      template: 'SWP',
      status: 'invalid sidecar',
      staff_id: 'J',
      doc_id: '1',
      swpd: '',
      processed_at: '',
      _detail: {
        template_name: 'Short test',
        overall_confidence: 0.2,
        ocr_preview: 'J\n1',
        pdfUrl: realPdfUrl,
        fields: [
          { name: 'swpd', value: '1', confidence: 0.2, required: true },
          { name: 'staff_id', value: 'J', confidence: 1, required: false }
        ]
      }
    },
    {
      filename: 'SWP-نور-الهدى-2026.pdf',
      template: null,
      status: 'no sidecar',
      staff_id: null,
      doc_id: null,
      swpd: null,
      processed_at: '',
      _detail: {
        template_name: '',
        overall_confidence: null,
        ocr_preview: '',
        pdfUrl: realPdfUrl,
        fields: []
      }
    },
    {
      filename: 'SWP-🦊-Fox-2026-0420.pdf',
      template: 'SafeWorkProcedure-HighRiskConstruction-2026',
      status: 'approved',
      staff_id: '👩🏽‍💻 Priya',
      doc_id: '88412',
      swpd: '20260420',
      processed_at: '2026-12-11T09:15:00Z',
      _detail: {
        template_name: 'Safe Work Procedure',
        overall_confidence: 0.99,
        ocr_preview: 'FOX-2026\n👩🏽‍💻 Priya',
        pdfUrl: realPdfUrl,
        fields: [
          { name: 'swpd', value: '20260420', confidence: 0.99, required: true },
          { name: 'staff_id', value: '👩🏽‍💻 Priya', confidence: 0.95, required: false }
        ]
      }
    }
  ];

  const rows = docs.map(({ _detail, ...row }) => row);
  const picked = docs.find((doc) => doc.filename === requestedDoc) || docs[0];
  const { _detail, ...pickedRow } = picked;
  const counts = { intake: 0, review: 1284, exceptions: 99, processed: 1000000 };

  return {
    ...payload,
    root: '/mnt/k_drive/Operations/Regional-Sites/South-East-Queensland/Temp/TM-Scan-Production-Archive-2026',
    user: {
      ...payload.user,
      username: 'aleksandra.wisniewska-kowalczyk@triplem-operations.example.com',
      accessLabel: 'SafeWorkProcedure-HighRiskConstruction-2026, AccountsPayable-Enterprise-Invoices'
    },
    folders: (payload.folders || []).map((folder) =>
      Object.hasOwn(counts, folder.id) ? { ...folder, count: counts[folder.id], missing: false } : folder
    ),
    documents: rows,
    selected: makeDetail(payload.folder, pickedRow, _detail)
  };
}

function buildEmptyPayload(payload) {
  return {
    ...payload,
    folders: (payload.folders || []).map((folder) => ({
      ...folder,
      count: folder.id === 'exceptions' ? 3 : 0,
      missing: false
    })),
    documents: [],
    selected: null
  };
}

function buildOnePayload(payload) {
  const first = payload.documents?.[0] || {
    filename: 'SWP-2026-0415-Hot-Work-Permit.pdf',
    template: 'swp',
    status: 'matched',
    staff_id: '1089',
    doc_id: '5104',
    swpd: '20260415',
    processed_at: '2026-12-11T08:41:00Z'
  };
  const selected =
    payload.selected && payload.selected.filename === first.filename
      ? payload.selected
      : makeDetail(payload.folder, first, {
          template_name: 'Safe Work Procedure',
          overall_confidence: 0.91,
          ocr_preview: `TRIPLE M - SAFE WORK PROCEDURE\nSWPD: ${first.swpd || '20260415'}`,
          fields: [
            { name: 'swpd', value: first.swpd || '20260415', confidence: 0.96, required: true, anchor: 'SWPD:' },
            { name: 'staff_id', value: first.staff_id || '1089', confidence: 0.91, required: true },
            { name: 'doc_id', value: first.doc_id || '5104', confidence: 0.89, required: true }
          ]
        });
  return {
    ...payload,
    folders: (payload.folders || []).map((folder) => ({
      ...folder,
      count: folder.id === payload.folder || folder.id === 'exceptions' ? 1 : folder.count,
      missing: false
    })),
    documents: [first],
    selected
  };
}

function buildHugePayload(payload, requestedDoc) {
  const realPdfUrl =
    payload.selected?.pdfUrl ||
    (payload.documents?.[0]?.filename
      ? `/file?folder=${encodeURIComponent(payload.folder)}&name=${encodeURIComponent(payload.documents[0].filename)}`
      : '/file?folder=review&name=missing.pdf');
  const statuses = ['matched', 'matched_incomplete', 'approved', 'unmatched'];
  const rows = Array.from({ length: 1000 }, (_, i) => {
    const n = String(i + 1).padStart(4, '0');
    return {
      filename: `SWP-2026-${n}.pdf`,
      template: i % 10 === 9 ? 'AccountsAP' : 'swp',
      status: statuses[i % statuses.length],
      staff_id: String(1000 + i),
      doc_id: String(5000 + i),
      swpd: `2026${n}`,
      processed_at: '2026-12-11T08:41:00Z'
    };
  });
  const picked = rows.find((row) => row.filename === requestedDoc) || rows[0];
  return {
    ...payload,
    folders: (payload.folders || []).map((folder) =>
      folder.id === payload.folder ? { ...folder, count: rows.length, missing: false } : folder
    ),
    documents: rows,
    selected: makeDetail(payload.folder, picked, {
      template_name: 'Safe Work Procedure',
      overall_confidence: 0.92,
      pdfUrl: realPdfUrl,
      ocr_preview: `TRIPLE M - SAFE WORK PROCEDURE\nSWPD: ${picked.swpd}\nStaff: ${picked.staff_id}`,
      fields: [
        { name: 'swpd', value: picked.swpd, confidence: 0.94, required: true },
        { name: 'staff_id', value: picked.staff_id, confidence: 0.9, required: false },
        { name: 'doc_id', value: picked.doc_id, confidence: 0.88, required: true }
      ]
    })
  };
}

/**
 * Swap the workspace payload at the server boundary for dev-only /break-ui inspection.
 * @param {string} mode
 * @param {any} payload
 * @param {string} [requestedDoc]
 */
export function applyBreakFixture(mode, payload, requestedDoc = '') {
  if (!payload?.authenticated || payload.folder === 'templates') return payload;
  if (mode === 'worst') return buildWorstPayload(payload, requestedDoc);
  if (mode === 'empty') return buildEmptyPayload(payload);
  if (mode === 'one') return buildOnePayload(payload);
  if (mode === 'huge') return buildHugePayload(payload, requestedDoc);
  return payload;
}
