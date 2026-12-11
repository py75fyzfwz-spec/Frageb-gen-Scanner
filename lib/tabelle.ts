// Bisherige Eingabetabelle einlesen und die neuen Bögen darin ergänzen (im Browser).
import ExcelJS from "exceljs";
import { SPALTEN, type Uebersprungen, type Zeile } from "./zeilen";

const GELB: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF2A8" } };

/** IDs immer vierstellig: 7 -> "0007". */
export function idText(n: number): string {
  return String(n).padStart(4, "0");
}

export interface TabellenStand {
  /** Höchste ID unter den Zeilen, in denen schon Daten stehen */
  hoechsteId: number;
  /** Zeilennummer (Excel, ab 1) der letzten Zeile mit Daten */
  letzteZeile: number;
  /** Anzahl Zeilen mit Daten */
  boegen: number;
}

async function laden(datei: File) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await datei.arrayBuffer());
  const ws = wb.getWorksheet("Tabelle1") ?? wb.worksheets[0];
  if (!ws) throw new Error("Die Tabelle hat kein Arbeitsblatt.");
  // Spalten über die Überschriften in Zeile 1 finden
  const spalte = new Map<string, number>();
  ws.getRow(1).eachCell((c, nr) => {
    const name = String(c.value ?? "").trim().toLowerCase();
    if (name) spalte.set(name, nr);
  });
  const fehlend = SPALTEN.filter((s) => !spalte.has(s.toLowerCase()));
  if (fehlend.length) throw new Error(`In Zeile 1 fehlen die Spalten ${fehlend.join(", ")}. Ist das die Eingabetabelle?`);
  return { wb, ws, spalte: (s: string) => spalte.get(s.toLowerCase())! };
}

function hatDaten(row: ExcelJS.Row, spalte: (s: string) => number) {
  return SPALTEN.some((s) => {
    if (s === "ID") return false;
    const v = row.getCell(spalte(s)).value;
    return v !== null && v !== undefined && String(v).trim() !== "";
  });
}

export async function tabelleLesen(datei: File): Promise<TabellenStand> {
  const { ws, spalte } = await laden(datei);
  let hoechsteId = 0;
  let letzteZeile = 1;
  let boegen = 0;
  ws.eachRow((row, nr) => {
    if (nr === 1 || !hatDaten(row, spalte)) return;
    boegen++;
    letzteZeile = nr;
    const id = parseInt(String(row.getCell(spalte("ID")).value ?? ""), 10);
    if (Number.isFinite(id)) hoechsteId = Math.max(hoechsteId, id);
  });
  return { hoechsteId, letzteZeile, boegen };
}

/**
 * Schreibt die neuen Bögen direkt unter die letzte Zeile mit Daten (vornummerierte leere Zeilen werden gefüllt).
 * Unsichere Felder werden gelb. Die Listen "Zu prüfen" und "Nicht ausgewertet" werden fortgeführt.
 */
export async function tabelleErgaenzen(
  datei: File,
  zeilen: Zeile[],
  startId: number,
  uebersprungen: Uebersprungen[],
): Promise<Blob> {
  const { wb, ws, spalte } = await laden(datei);
  let letzteZeile = 1;
  ws.eachRow((row, nr) => {
    if (nr > 1 && hatDaten(row, spalte)) letzteZeile = nr;
  });
  // Format der Datumsspalte von einer bestehenden Zeile übernehmen
  const datumFormat = letzteZeile > 1 ? ws.getRow(letzteZeile).getCell(spalte("datum")).numFmt : undefined;

  zeilen.forEach((z, i) => {
    const row = ws.getRow(letzteZeile + 1 + i);
    for (const s of SPALTEN) {
      const cell = row.getCell(spalte(s));
      if (s === "ID") {
        cell.value = idText(startId + i);
        cell.numFmt = "@";
      } else {
        cell.value = z.werte[s] ?? null;
        if (s === "datum") cell.numFmt = datumFormat || "dd.mm.yyyy";
      }
      cell.fill = z.pruefen.includes(s) ? GELB : { type: "pattern", pattern: "none" };
    }
    row.commit();
  });

  const pruef = wb.getWorksheet("Zu prüfen") ?? wb.addWorksheet("Zu prüfen");
  if (pruef.rowCount === 0) {
    pruef.addRow(["ID", "Datei", "Seite", "Spalten prüfen", "Hinweis"]);
    pruef.getRow(1).font = { bold: true };
    pruef.columns = [{ width: 8 }, { width: 30 }, { width: 7 }, { width: 25 }, { width: 80 }];
  }
  zeilen.forEach((z, i) => {
    if (z.pruefen.length) pruef.addRow([idText(startId + i), z.datei, z.seite, z.pruefen.join(", "), z.hinweise.join(" ")]);
  });

  if (uebersprungen.length) {
    const nicht = wb.getWorksheet("Nicht ausgewertet") ?? wb.addWorksheet("Nicht ausgewertet");
    if (nicht.rowCount === 0) {
      nicht.addRow(["Datei", "Seite", "Grund"]);
      nicht.getRow(1).font = { bold: true };
      nicht.columns = [{ width: 30 }, { width: 7 }, { width: 80 }];
    }
    for (const u of uebersprungen) nicht.addRow([u.datei, u.seite, u.grund]);
  }

  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
