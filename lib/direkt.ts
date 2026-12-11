// Reine Browser-Version (GitHub Pages): beantwortet die /api/...-Aufrufe der Oberfläche direkt im Browser.
// Der API-Schlüssel wird vom Nutzer eingegeben und nur in diesem Browser gespeichert.
// Files API und Batches erlauben keine Aufrufe aus dem Browser (CORS), deshalb:
// Bilder bleiben im Arbeitsspeicher und gehen direkt mit der Anfrage mit; kein Sammelauftrag.
import Anthropic from "@anthropic-ai/sdk";
import { antwortAuswerten, baueAnfrage } from "./anfrage";
import { geminiAuswerten, geminiBatchErgebnisse, geminiBatchStand, geminiBatchStarten, geminiDateiLoeschen, geminiHochladen, istGemini } from "./gemini";

const bilder = new Map<string, string>(); // lokale ID -> Base64-JPEG
let zaehler = 0;

async function base64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export const SCHLUESSEL_SPEICHER = "fragebogen-api-key";
export const GEMINI_SCHLUESSEL_SPEICHER = "fragebogen-gemini-key";
export const MODELL_SPEICHER = "fragebogen-modell";
/** cent: grober Preis pro Bogen bei sofortiger Auswertung (für die Kostenschätzung). */
export const MODELLE = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5 (genaueste, ca. 2 Cent pro Bogen)", cent: 2 },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (ca. 1 Cent pro Bogen)", cent: 1 },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5 (günstigste Claude-Stufe, ungenau)", cent: 0.1 },
  { id: "gemini-3.8-flash", name: "Google Gemini 3.8 Flash (Test, ca. 0,6 Cent pro Bogen)", cent: 0.6 },
  { id: "gemini-3.6-flash", name: "Google Gemini 3.6 Flash (Test, Vorgänger, gleicher Preis)", cent: 0.6 },
  { id: "gemini-3.5-flash-lite", name: "Google Gemini 3.5 Flash-Lite (Test, ca. 0,2 Cent pro Bogen)", cent: 0.2 },
];
export function modell(): string {
  try {
    const m = localStorage.getItem(MODELL_SPEICHER);
    return MODELLE.some((x) => x.id === m) ? m! : MODELLE[0].id;
  } catch {
    return MODELLE[0].id;
  }
}

/** Speicherort des Schlüssels für den Anbieter des Modells (Anthropic oder Google). */
export function schluesselSpeicher(m: string = modell()) {
  return istGemini(m) ? GEMINI_SCHLUESSEL_SPEICHER : SCHLUESSEL_SPEICHER;
}

export function schluessel(m: string = modell()): string {
  try {
    return localStorage.getItem(schluesselSpeicher(m)) ?? "";
  } catch {
    return "";
  }
}

function client() {
  const apiKey = schluessel();
  if (!apiKey) throw new Error("Bitte zuerst oben den API-Schlüssel eingeben.");
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
}

const antwort = (daten: unknown, status = 200) =>
  new Response(JSON.stringify(daten), { status, headers: { "content-type": "application/json" } });

function fehler(err: unknown) {
  if (err instanceof Anthropic.AuthenticationError) return antwort({ fehler: "Der API-Schlüssel ist ungültig." }, 400);
  if (err instanceof Anthropic.RateLimitError) return antwort({ fehler: "Zu viele Anfragen, bitte kurz warten." }, 429);
  if (err instanceof Anthropic.APIError) return antwort({ fehler: "Fehler bei Claude: " + err.message }, err.status ?? 502);
  return antwort({ fehler: err instanceof Error ? err.message : String(err) }, 400);
}


export async function direktApi(url: string, init?: RequestInit): Promise<Response> {
  try {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;

    if (url === "/api/upload") {
      if (!schluessel()) throw new Error("Bitte zuerst oben den API-Schlüssel eingeben.");
      const bild = (init!.body as FormData).get("bild") as Blob;
      // Gemini: Bild in Googles Files API legen (bleibt 48 Stunden, nötig für den Sammelauftrag)
      if (istGemini(modell())) return antwort({ fileId: await geminiHochladen(bild, `seite-${zaehler++}`, schluessel()) });
      const id = `lokal_${Date.now().toString(36)}_${zaehler++}`;
      bilder.set(id, await base64(bild));
      return antwort({ fileId: id });
    }

    if (url === "/api/extract") {
      const m = modell();
      const geminiDatei = String(body.fileId).startsWith("files/");
      if (geminiDatei && !istGemini(m)) {
        return antwort({
          ok: false,
          fehler: "Diese Seite wurde für Gemini hochgeladen. Bitte oben ein Gemini-Modell wählen oder neuen Auftrag beginnen.",
          wiederholbar: false,
        });
      }
      if (geminiDatei) {
        const { status, ...ergebnis } = await geminiAuswerten({ datei: body.fileId }, m, schluessel(m));
        return antwort(ergebnis, status ?? 200);
      }
      const daten = bilder.get(body.fileId);
      if (!daten) {
        return antwort({
          ok: false,
          fehler: "Bild nicht mehr im Speicher (Seite wurde neu geladen). Bitte neuen Auftrag beginnen und Dateien erneut auswählen.",
          wiederholbar: false,
        });
      }
      if (istGemini(m)) {
        const { status, ...ergebnis } = await geminiAuswerten({ base64: daten }, m, schluessel(m));
        return antwort(ergebnis, status ?? 200);
      }
      try {
        // Haiku hat keine serverseitige Ausweich-Option bei Ablehnungen
        const msg = m.includes("haiku")
          ? await client().messages.create(baueAnfrage({ base64: daten }, m, "low"))
          : await client().beta.messages.create({
              ...baueAnfrage({ base64: daten }, m, "low"),
              betas: ["server-side-fallback-2026-07-01"],
              fallbacks: "default",
            });
        return antwort(antwortAuswerten(msg));
      } catch (err) {
        const r = fehler(err);
        const d = await r.json();
        return antwort({ ok: false, fehler: d.fehler, wiederholbar: r.status === 429 || r.status >= 500 }, r.status);
      }
    }

    if (url === "/api/cleanup") {
      let fehlgeschlagen = 0;
      for (const id of body.fileIds as string[]) {
        bilder.delete(id);
        if (id.startsWith("files/") && !(await geminiDateiLoeschen(id, schluessel("gemini")).catch(() => false))) fehlgeschlagen++;
      }
      return antwort({ geloescht: body.fileIds.length - fehlgeschlagen, fehlgeschlagen });
    }

    // Sammelauftrag (nur Gemini): batchId = "gemini:" + Namen der Teilaufträge
    if (url === "/api/batch") {
      const m = modell();
      const ids = body.fileIds as string[];
      if (!istGemini(m)) throw new Error("Sammelaufträge gibt es in der Testversion nur mit Gemini.");
      if (ids.some((id) => !id.startsWith("files/"))) {
        throw new Error("Einige Seiten wurden nicht für Gemini hochgeladen. Bitte neuen Auftrag beginnen und mit gewähltem Gemini-Modell hochladen.");
      }
      const namen = await geminiBatchStarten(ids, m, schluessel(m));
      return antwort({ batchId: "gemini:" + namen.join(",") });
    }
    const batch = url.match(/^\/api\/batch\/([^/]+)(\/results)?$/);
    if (batch) {
      const id = decodeURIComponent(batch[1]);
      if (!id.startsWith("gemini:")) throw new Error("Unbekannter Sammelauftrag.");
      const namen = id.slice("gemini:".length).split(",");
      const key = schluessel("gemini");
      if (batch[2]) return antwort({ ergebnisse: await geminiBatchErgebnisse(namen, key) });
      return antwort(await geminiBatchStand(namen, key));
    }

    return antwort({ fehler: "Unbekannte Anfrage " + url }, 404);
  } catch (err) {
    return fehler(err);
  }
}
