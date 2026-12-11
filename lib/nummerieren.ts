// Stempelt die ID jedes Bogens oben rechts auf die Original-Scans (im Browser) und gibt eine PDF pro Datei zurück.
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

/** ids: Seitennummer (ab 1) -> ID-Text, z. B. 3 -> "0307". Seiten ohne ID bleiben ohne Stempel. */
export async function pdfNummerieren(datei: File, ids: Map<number, string>): Promise<Blob> {
  const daten = new Uint8Array(await datei.arrayBuffer());
  const istPdf = datei.type === "application/pdf" || datei.name.toLowerCase().endsWith(".pdf");
  let doc: PDFDocument;
  if (istPdf) {
    doc = await PDFDocument.load(daten, { ignoreEncryption: true });
  } else {
    // Einzelnes Bild (JPG/PNG): eine Seite in Bildgröße
    doc = await PDFDocument.create();
    const bild = datei.type === "image/png" ? await doc.embedPng(daten) : await doc.embedJpg(daten);
    const w = 595, h = (bild.height * 595) / bild.width; // Breite wie A4

    doc.addPage([w, h]).drawImage(bild, { x: 0, y: 0, width: w, height: h });
  }
  const schrift = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.getPages().forEach((seite, i) => {
    const id = ids.get(i + 1);
    if (!id) return;
    const { width, height } = seite.getSize();
    const groesse = Math.max(14, Math.min(width, height) * 0.04);
    const text = id;
    const breite = schrift.widthOfTextAtSize(text, groesse);
    const rand = groesse * 0.6;
    const x = width - breite - rand * 2;
    const y = height - groesse - rand * 2;
    seite.drawRectangle({
      x: x - rand / 2, y: y - rand / 2, width: breite + rand, height: groesse + rand * 0.8,
      color: rgb(1, 1, 1), borderColor: rgb(0.8, 0, 0), borderWidth: 1.5,
    });
    seite.drawText(text, { x, y: y + groesse * 0.1, size: groesse, font: schrift, color: rgb(0.8, 0, 0) });
  });
  const bytes = await doc.save();
  return new Blob([bytes as BlobPart], { type: "application/pdf" });
}
