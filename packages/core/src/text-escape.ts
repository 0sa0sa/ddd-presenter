/** Escaping and fingerprints shared by the SVG, draw.io and Mermaid writers. */

/** Text and attribute values in SVG / XML. */
export const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** An XML attribute that keeps its line breaks (draw.io labels). */
export const xmlAttr = (s: string) => xmlText(s).replace(/\n/g, "&#xa;");

/** Text inside a Mermaid label: entity codes for the characters Mermaid would parse, line breaks as spaces. */
export function mermaidText(s: string): string {
  return s.replace(/#/g, "#35;").replace(/;/g, "#59;").replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;").replace(/[\r\n]+/g, " ");
}

/** FNV-1a (32 bit) as 8 hex digits. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** A one-page, uncompressed draw.io file around `cells` (mxCell / object elements). */
export function drawioFile(diagramId: string, name: string, cells: readonly string[]): string {
  return [
    `<mxfile host="DDD Presenter" type="device">`,
    `  <diagram id="${xmlAttr(diagramId)}" name="${xmlAttr(name)}">`,
    `    <mxGraphModel grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" math="0" shadow="0">`,
    `      <root>`,
    `        <mxCell id="0" />`,
    `        <mxCell id="1" parent="0" />`,
    ...cells.map((c) => `        ${c}`),
    `      </root>`,
    `    </mxGraphModel>`,
    `  </diagram>`,
    `</mxfile>`,
    "",
  ].join("\n");
}
