import { strToU8, zipSync } from "fflate";
import type { WorkspaceArtifacts } from "./artifacts";
import type { AuditReport } from "./types";

/**
 * Strips XML 1.0 illegal control characters and escapes XML special chars.
 */
function xmlEscape(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function colLetter(colIdx1Based: number): string {
  let n = colIdx1Based;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

type CellSpec =
  | { kind: "str"; value: string; style?: number }
  | { kind: "num"; value: number; style?: number }
  | { kind: "formula"; formula: string; cached: number | string; isStringResult?: boolean; style?: number };

function renderCell(rowNum: number, colNum: number, cell: CellSpec): string {
  const ref = `${colLetter(colNum)}${rowNum}`;
  const sAttr = cell.style ? ` s="${cell.style}"` : "";
  if (cell.kind === "num") {
    const numVal = Number.isFinite(cell.value) ? cell.value : 0;
    return `<c r="${ref}"${sAttr}><v>${numVal}</v></c>`;
  }
  if (cell.kind === "formula") {
    // OOXML formulas MUST NOT have a leading '='
    const cleanFormula = cell.formula.replace(/^=+/, "");
    if (cell.isStringResult) {
      return `<c r="${ref}" t="str"${sAttr}><f>${xmlEscape(cleanFormula)}</f><v>${xmlEscape(cell.cached)}</v></c>`;
    }
    return `<c r="${ref}"${sAttr}><f>${xmlEscape(cleanFormula)}</f><v>${Number.isFinite(Number(cell.cached)) ? Number(cell.cached) : 0}</v></c>`;
  }
  // Use inlineStr for all untrusted text so strings can never be misparsed as formulas
  return `<c r="${ref}" t="inlineStr"${sAttr}><is><t xml:space="preserve">${xmlEscape(cell.value)}</t></is></c>`;
}

function buildSheetXml(rows: CellSpec[][], colWidths?: number[]): string {
  const colsXml = colWidths?.length
    ? `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>`
    : "";

  const sheetData = rows
    .map((cells, rIdx) => {
      const rNum = rIdx + 1;
      const cellXml = cells.map((c, cIdx) => renderCell(rNum, cIdx + 1, c)).join("");
      return `<row r="${rNum}">${cellXml}</row>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${colsXml}
  <sheetData>${sheetData}</sheetData>
</worksheet>`;
}

const S_HEADER = 1;
const S_BOLD = 2;

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
}

export function buildAuditWorkbookXlsx(report: AuditReport, artifacts: WorkspaceArtifacts): Uint8Array {
  // Sheet 1: Executive Summary
  const summaryRows: CellSpec[][] = [
    [
      { kind: "str", value: "AgentReady — 25-Rule Audit & URL Coverage Workbook", style: S_BOLD },
      { kind: "str", value: report.domain, style: S_BOLD },
    ],
    [
      { kind: "str", value: "Audited At" },
      { kind: "str", value: report.auditedAt },
      { kind: "str", value: "Workspace Revision" },
      { kind: "num", value: artifacts.revision },
    ],
    [],
    [
      { kind: "str", value: "Pillar", style: S_HEADER },
      { kind: "str", value: "Observed Points", style: S_HEADER },
      { kind: "str", value: "Projected Points", style: S_HEADER },
      { kind: "str", value: "Max Points", style: S_HEADER },
      { kind: "str", value: "Lift (Delta)", style: S_HEADER },
    ],
  ];

  const pillarStartRow = 5;
  for (let i = 0; i < report.pillars.length; i++) {
    const p = report.pillars[i];
    const proj = artifacts.projectedPillars.find((pp) => pp.id === p.id);
    const projPts = proj ? proj.pointsEarned : p.pointsEarned;
    const rowNum = pillarStartRow + i;
    summaryRows.push([
      { kind: "str", value: p.title },
      { kind: "num", value: p.pointsEarned },
      { kind: "num", value: projPts },
      { kind: "num", value: p.maxPoints },
      { kind: "formula", formula: `C${rowNum}-B${rowNum}`, cached: projPts - p.pointsEarned },
    ]);
  }
  const pillarEndRow = pillarStartRow + report.pillars.length - 1;
  const totalRow = pillarEndRow + 1;
  summaryRows.push([
    { kind: "str", value: "Total Score", style: S_BOLD },
    { kind: "formula", formula: `SUM(B${pillarStartRow}:B${pillarEndRow})`, cached: report.totalScore, style: S_BOLD },
    { kind: "formula", formula: `SUM(C${pillarStartRow}:C${pillarEndRow})`, cached: artifacts.projectedScore, style: S_BOLD },
    { kind: "formula", formula: `SUM(D${pillarStartRow}:D${pillarEndRow})`, cached: 100, style: S_BOLD },
    { kind: "formula", formula: `C${totalRow}-B${totalRow}`, cached: artifacts.projectedScore - report.totalScore, style: S_BOLD },
  ]);
  // Grade row using exact scoreToGrade thresholds: 90 A, 80 B, 65 C, 50 D, else F
  summaryRows.push([
    { kind: "str", value: "Grade", style: S_BOLD },
    {
      kind: "formula",
      formula: `IF(B${totalRow}>=90,"A",IF(B${totalRow}>=80,"B",IF(B${totalRow}>=65,"C",IF(B${totalRow}>=50,"D","F"))))`,
      cached: report.grade,
      isStringResult: true,
      style: S_BOLD,
    },
    {
      kind: "formula",
      formula: `IF(C${totalRow}>=90,"A",IF(C${totalRow}>=80,"B",IF(C${totalRow}>=65,"C",IF(C${totalRow}>=50,"D","F"))))`,
      cached: artifacts.projectedGrade,
      isStringResult: true,
      style: S_BOLD,
    },
  ]);

  // Sheet 2: 25-Rule Audit
  const ruleRows: CellSpec[][] = [
    [
      { kind: "str", value: "Rule ID", style: S_HEADER },
      { kind: "str", value: "Pillar", style: S_HEADER },
      { kind: "str", value: "Rule Title", style: S_HEADER },
      { kind: "str", value: "Observed Status", style: S_HEADER },
      { kind: "str", value: "Observed Pts", style: S_HEADER },
      { kind: "str", value: "Max Pts", style: S_HEADER },
      { kind: "str", value: "Projected Pts", style: S_HEADER },
      { kind: "str", value: "Delta", style: S_HEADER },
      { kind: "str", value: "Measured Evidence", style: S_HEADER },
      { kind: "str", value: "Concrete Remediation", style: S_HEADER },
    ],
  ];

  for (let i = 0; i < report.rules.length; i++) {
    const r = report.rules[i];
    const pr = artifacts.projectedRules.find((x) => x.id === r.id);
    const projPts = pr ? pr.pointsEarned : r.pointsEarned;
    const rowNum = i + 2;
    ruleRows.push([
      { kind: "str", value: r.id },
      { kind: "str", value: r.pillar },
      { kind: "str", value: r.title },
      { kind: "str", value: r.status.toUpperCase() },
      { kind: "num", value: r.pointsEarned },
      { kind: "num", value: r.maxPoints },
      { kind: "num", value: projPts },
      { kind: "formula", formula: `G${rowNum}-E${rowNum}`, cached: projPts - r.pointsEarned },
      { kind: "str", value: r.evidence },
      { kind: "str", value: r.fix },
    ]);
  }
  const lastRuleRow = report.rules.length + 1;
  const ruleTotalRow = lastRuleRow + 1;
  ruleRows.push([
    { kind: "str", value: "TOTAL", style: S_BOLD },
    { kind: "str", value: "" },
    { kind: "str", value: "All 25 Rules", style: S_BOLD },
    { kind: "str", value: "" },
    { kind: "formula", formula: `SUM(E2:E${lastRuleRow})`, cached: report.totalScore, style: S_BOLD },
    { kind: "formula", formula: `SUM(F2:F${lastRuleRow})`, cached: 100, style: S_BOLD },
    { kind: "formula", formula: `SUM(G2:G${lastRuleRow})`, cached: artifacts.projectedScore, style: S_BOLD },
    { kind: "formula", formula: `G${ruleTotalRow}-E${ruleTotalRow}`, cached: artifacts.projectedScore - report.totalScore, style: S_BOLD },
  ]);

  // Sheet 3: URL & Bot Coverage
  const coverageRows: CellSpec[][] = [
    [
      { kind: "str", value: "AI Crawler Bot Matrix", style: S_BOLD },
    ],
    [
      { kind: "str", value: "Bot User-Agent", style: S_HEADER },
      { kind: "str", value: "Root (/)", style: S_HEADER },
      { kind: "str", value: "/docs", style: S_HEADER },
      { kind: "str", value: "/api", style: S_HEADER },
      { kind: "str", value: "/pricing", style: S_HEADER },
      { kind: "str", value: "Explicit Group", style: S_HEADER },
    ],
  ];
  for (const row of report.signals.botMatrix ?? []) {
    coverageRows.push([
      { kind: "str", value: row.bot },
      { kind: "str", value: row.root ? "ALLOW" : "DISALLOW" },
      { kind: "str", value: row.docs ? "ALLOW" : "DISALLOW" },
      { kind: "str", value: row.api ? "ALLOW" : "DISALLOW" },
      { kind: "str", value: row.pricing ? "ALLOW" : "DISALLOW" },
      { kind: "str", value: row.explicitGroup ? "Yes" : "Wildcard" },
    ]);
  }
  coverageRows.push([], [
    { kind: "str", value: "Curated llms.txt URLs", style: S_BOLD },
    {
      kind: "str",
      value: report.signals.sitemapCoverage?.partialCoverage
        ? `Sampled coverage (${report.signals.sitemapCoverage.retainedSampleUrls} of ${report.signals.sitemapCoverage.totalPageUrlsDiscovered} discovered)`
        : "Complete within crawled sources",
    },
  ]);
  coverageRows.push([
    { kind: "str", value: "Category", style: S_HEADER },
    { kind: "str", value: "Title", style: S_HEADER },
    { kind: "str", value: "URL", style: S_HEADER },
    { kind: "str", value: "Summary", style: S_HEADER },
    { kind: "str", value: "Status", style: S_HEADER },
  ]);
  for (const e of artifacts.curatedEntries) {
    coverageRows.push([
      { kind: "str", value: e.category },
      { kind: "str", value: e.title },
      { kind: "str", value: e.url },
      { kind: "str", value: e.summary },
      { kind: "str", value: "Included" },
    ]);
  }

  // Sheet 4: Fetch Diagnostics
  const diagRows: CellSpec[][] = [
    [
      { kind: "str", value: "Endpoint Path", style: S_HEADER },
      { kind: "str", value: "HTTP Status", style: S_HEADER },
      { kind: "str", value: "Classification", style: S_HEADER },
      { kind: "str", value: "Content-Type", style: S_HEADER },
      { kind: "str", value: "Bytes", style: S_HEADER },
      { kind: "str", value: "Latency (ms)", style: S_HEADER },
      { kind: "str", value: "Redirects", style: S_HEADER },
      { kind: "str", value: "Provenance", style: S_HEADER },
      { kind: "str", value: "Diagnostic Evidence", style: S_HEADER },
    ],
  ];
  for (const [p, d] of Object.entries(report.fetchSummary)) {
    diagRows.push([
      { kind: "str", value: p },
      { kind: "num", value: d.status },
      { kind: "str", value: d.classification ?? "ok" },
      { kind: "str", value: d.contentType || "" },
      { kind: "num", value: d.byteLength },
      { kind: "num", value: d.durationMs },
      { kind: "num", value: d.redirectChain?.length ?? 0 },
      { kind: "str", value: d.provenance ?? "live" },
      { kind: "str", value: d.diagnosticEvidence ?? d.error ?? "" },
    ]);
  }

  const sheet1 = buildSheetXml(summaryRows, [34, 18, 18, 14, 14]);
  const sheet2 = buildSheetXml(ruleRows, [10, 14, 38, 14, 14, 10, 14, 10, 48, 48]);
  const sheet3 = buildSheetXml(coverageRows, [24, 32, 48, 48, 14, 14]);
  const sheet4 = buildSheetXml(diagRows, [28, 12, 16, 26, 12, 12, 10, 12, 46]);

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Executive Summary" sheetId="1" r:id="rId1"/>
    <sheet name="25-Rule Audit" sheetId="2" r:id="rId2"/>
    <sheet name="URL &amp; Bot Coverage" sheetId="3" r:id="rId3"/>
    <sheet name="Fetch Diagnostics" sheetId="4" r:id="rId4"/>
  </sheets>
  <calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return zipSync({
    "[Content_Types].xml": strToU8(contentTypesXml),
    "_rels/.rels": strToU8(rootRelsXml),
    "xl/workbook.xml": strToU8(workbookXml),
    "xl/_rels/workbook.xml.rels": strToU8(workbookRelsXml),
    "xl/styles.xml": strToU8(buildStylesXml()),
    "xl/worksheets/sheet1.xml": strToU8(sheet1),
    "xl/worksheets/sheet2.xml": strToU8(sheet2),
    "xl/worksheets/sheet3.xml": strToU8(sheet3),
    "xl/worksheets/sheet4.xml": strToU8(sheet4),
  });
}
