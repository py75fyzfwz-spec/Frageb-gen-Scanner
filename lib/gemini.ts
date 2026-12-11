// Google Gemini als zweiter Anbieter: gleiche Regeln und gleiches Schema wie bei Claude (lib/fragebogen.ts).
// Läuft im Browser (GitHub-Pages-Version) und auf dem Server; nutzt nur fetch, kein SDK.
import { EXTRAKTION_SCHEMA, SYSTEM_PROMPT, USER_PROMPT, type Extraktion } from "./fragebogen";
import type { Ergebnis } from "./claude-typen";

export const GEMINI_BASIS = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_URL = `${GEMINI_BASIS}/models`;

export function istGemini(modell: string) {
  return modell.startsWith("gemini");
}

/** Bild einer Seite: entweder direkt (Base64-JPEG) oder als Datei in der Gemini Files API ("files/…"). */
export type GeminiBild = { base64: string } | { datei: string };

/** Anfrage für eine Seite; gleich für Sofort und Sammelauftrag. */
export function geminiAnfrage(bild: GeminiBild) {
  const bildTeil =
    "base64" in bild
      ? { inlineData: { mimeType: "image/jpeg", data: bild.base64 } }
      : { fileData: { mimeType: "image/jpeg", fileUri: `${GEMINI_BASIS}/${bild.datei}` } };
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [bildTeil, { text: USER_PROMPT }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: EXTRAKTION_SCHEMA,
      thinkingConfig: { thinkingLevel: "low" },
    },
  };
}

/** Wertet eine Seite mit Gemini aus. */
export async function geminiAuswerten(bild: GeminiBild, modell: string, apiKey: string): Promise<Ergebnis & { status?: number }> {
  // Gemini meldet bei hoher Last oft kurz 503 oder 429: dann hier selbst ein paar Mal warten und neu versuchen.
  let ergebnis: Ergebnis & { status?: number } = { ok: false, fehler: "Nicht ausgewertet.", wiederholbar: true };
  for (let versuch = 0; versuch < 5; versuch++) {
    ergebnis = await einmal(bild, modell, apiKey);
    if (ergebnis.ok || !(ergebnis.status === 429 || ergebnis.status === 503)) break;
    await new Promise((r) => setTimeout(r, 2000 * 2 ** versuch));
  }
  return ergebnis;
}

async function einmal(bild: GeminiBild, modell: string, apiKey: string): Promise<Ergebnis & { status?: number }> {
  const body = geminiAnfrage(bild);
  let res: Response;
  try {
    res = await fetch(`${GEMINI_URL}/${modell}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, fehler: "Keine Verbindung zu Gemini: " + String(err), wiederholbar: true, status: 502 };
  }
  if (!res.ok) {
    let text = "";
    try {
      text = ((await res.json()) as { error?: { message?: string } }).error?.message ?? "";
    } catch {}
    const ungueltig = res.status === 400 && /api key/i.test(text);
    return {
      ok: false,
      fehler: ungueltig ? "Der Gemini-API-Schlüssel ist ungültig." : `Fehler bei Gemini (${res.status}): ${text}`,
      wiederholbar: res.status === 429 || res.status >= 500,
      status: res.status,
    };
  }
  return antwortLesen(await res.json());
}

interface GeminiAntwort {
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  promptFeedback?: { blockReason?: string };
}

/** Liest eine generateContent-Antwort aus (auch die einzelnen Antworten eines Sammelauftrags). */
export function antwortLesen(daten: GeminiAntwort): Ergebnis {
  const kandidat = daten.candidates?.[0];
  if (!kandidat) {
    return { ok: false, fehler: "Gemini hat die Seite abgelehnt (" + (daten.promptFeedback?.blockReason ?? "ohne Grund") + ").", wiederholbar: false };
  }
  if (kandidat.finishReason === "MAX_TOKENS") {
    return { ok: false, fehler: "Antwort war zu lang und wurde abgeschnitten.", wiederholbar: true };
  }
  const text = (kandidat.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
  try {
    return { ok: true, daten: JSON.parse(text) as Extraktion };
  } catch {
    return { ok: false, fehler: "Antwort von Gemini war kein gültiges JSON (" + (kandidat.finishReason ?? "") + ").", wiederholbar: true };
  }
}

// ---------------------------------------------------------------------------
// Dateien und Sammelauftrag (Batch API, halber Preis)

/** Lädt ein Seitenbild in die Gemini Files API (wird dort nach 48 Stunden gelöscht). Gibt "files/…" zurück. */
export async function geminiHochladen(bild: Blob, name: string, apiKey: string): Promise<string> {
  const grenze = "----seite" + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ file: { displayName: name } });
  const body = new Blob([
    `--${grenze}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${grenze}\r\nContent-Type: image/jpeg\r\n\r\n`,
    bild,
    `\r\n--${grenze}--\r\n`,
  ]);
  const res = await fetch(GEMINI_BASIS.replace("/v1beta", "/upload/v1beta") + "/files?uploadType=multipart", {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": `multipart/related; boundary=${grenze}`, "x-goog-upload-protocol": "multipart" },
    body,
  });
  const d = (await res.json().catch(() => ({}))) as { file?: { name?: string }; error?: { message?: string } };
  if (!res.ok || !d.file?.name) throw new Error(`Hochladen zu Gemini fehlgeschlagen (${res.status}): ${d.error?.message ?? ""}`);
  return d.file.name;
}

export async function geminiDateiLoeschen(datei: string, apiKey: string): Promise<boolean> {
  const res = await fetch(`${GEMINI_BASIS}/${datei}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey } });
  return res.ok || res.status === 404;
}

/** Höchstens so viele Bytes pro Sammelauftrag-Anfrage (Google erlaubt 20 MB). */
const MAX_BYTES = 15_000_000;

/** Legt einen oder mehrere Sammelaufträge an (je nach Größe). Gibt die Auftragsnamen zurück. */
export async function geminiBatchStarten(dateien: string[], modell: string, apiKey: string): Promise<string[]> {
  const gruppen: Array<{ texte: string[]; keys: string[] }> = [];
  let aktuell = { texte: [] as string[], keys: [] as string[] };
  let groesse = 0;
  for (const datei of dateien) {
    const t = JSON.stringify({ request: geminiAnfrage({ datei }), metadata: { key: datei } });
    if (groesse + t.length > MAX_BYTES && aktuell.texte.length) {
      gruppen.push(aktuell);
      aktuell = { texte: [], keys: [] };
      groesse = 0;
    }
    aktuell.texte.push(t);
    aktuell.keys.push(datei);
    groesse += t.length + 1;
  }
  if (aktuell.texte.length) gruppen.push(aktuell);

  const namen: string[] = [];
  for (const [i, g] of gruppen.entries()) {
    const body = `{"batch":{"displayName":"fragebogen-${Date.now()}-${i + 1}","inputConfig":{"requests":{"requests":[${g.texte.join(",")}]}}}}`;
    const res = await fetch(`${GEMINI_URL}/${modell}:batchGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body,
    });
    const d = (await res.json().catch(() => ({}))) as { name?: string; error?: { message?: string; status?: string } };
    if (!res.ok || !d.name) {
      const tipp = d.error?.status === "FAILED_PRECONDITION" ? " Sammelaufträge gehen nur mit aktivierter Abrechnung im Google-Projekt." : "";
      const schon = namen.length ? ` (${namen.length} Teilaufträge laufen bereits)` : "";
      throw new Error(`Gemini-Sammelauftrag abgelehnt (${res.status}): ${(d.error?.message ?? "").replace(/\.$/, "")}.${tipp}${schon}`);
    }
    // Reihenfolge merken, falls Google die Schlüssel nicht mit zurückgibt
    try { localStorage.setItem("gemini-batch-" + d.name, JSON.stringify(g.keys)); } catch {}
    namen.push(d.name);
  }
  return namen;
}

interface BatchStand {
  name?: string;
  done?: boolean;
  error?: { message?: string };
  metadata?: {
    state?: string;
    batchStats?: { requestCount?: string; successfulRequestCount?: string; failedRequestCount?: string; pendingRequestCount?: string };
    output?: { inlinedResponses?: InlineListe };
  };
  response?: { inlinedResponses?: InlineListe };
}
type InlineEintrag = { response?: GeminiAntwort; error?: { message?: string }; metadata?: { key?: string } };
type InlineListe = InlineEintrag[] | { inlinedResponses?: InlineEintrag[] };

async function standHolen(name: string, apiKey: string): Promise<BatchStand> {
  const res = await fetch(`${GEMINI_BASIS}/${name}`, { headers: { "x-goog-api-key": apiKey } });
  const d = (await res.json().catch(() => ({}))) as BatchStand & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stand des Gemini-Sammelauftrags unbekannt (${res.status}): ${d.error?.message ?? ""}`);
  return d;
}

const FERTIG = ["JOB_STATE_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED", "BATCH_STATE_SUCCEEDED", "BATCH_STATE_FAILED", "BATCH_STATE_CANCELLED", "BATCH_STATE_EXPIRED"];

/** Stand aller Teilaufträge, in der Form, die die Oberfläche von Claude kennt. */
export async function geminiBatchStand(namen: string[], apiKey: string) {
  let gesamt = 0, ok = 0, fehler = 0, fertig = true;
  for (const name of namen) {
    const b = await standHolen(name, apiKey);
    const st = b.metadata?.batchStats ?? {};
    const n = Number(st.requestCount ?? 0) || (JSON.parse(localStorage.getItem("gemini-batch-" + name) ?? "[]") as string[]).length;
    const istFertig = !!b.done || FERTIG.includes(b.metadata?.state ?? "");
    gesamt += n;
    ok += istFertig ? Number(st.successfulRequestCount ?? n) : Number(st.successfulRequestCount ?? 0);
    fehler += Number(st.failedRequestCount ?? 0);
    if (!istFertig) fertig = false;
  }
  return {
    status: fertig ? "ended" : "in_progress",
    zaehler: { processing: Math.max(0, gesamt - ok - fehler), succeeded: ok, errored: fehler, canceled: 0, expired: 0 },
  };
}

/** Ergebnisse aller (fertigen) Teilaufträge, nach Datei. */
export async function geminiBatchErgebnisse(namen: string[], apiKey: string): Promise<Record<string, Ergebnis>> {
  const ergebnisse: Record<string, Ergebnis> = {};
  for (const name of namen) {
    const b = await standHolen(name, apiKey);
    const keys = JSON.parse(localStorage.getItem("gemini-batch-" + name) ?? "[]") as string[];
    const roh = b.response?.inlinedResponses ?? b.metadata?.output?.inlinedResponses;
    const liste = Array.isArray(roh) ? roh : roh?.inlinedResponses ?? [];
    if (!liste.length) {
      const grund = b.error?.message ?? b.metadata?.state ?? "keine Ergebnisse";
      for (const k of keys) ergebnisse[k] = { ok: false, fehler: "Sammelauftrag ohne Ergebnis: " + grund, wiederholbar: true };
      continue;
    }
    liste.forEach((e, i) => {
      const key = e.metadata?.key ?? keys[i];
      if (!key) return;
      ergebnisse[key] = e.response
        ? antwortLesen(e.response)
        : { ok: false, fehler: "Fehler bei Gemini: " + (e.error?.message ?? "unbekannt"), wiederholbar: true };
    });
  }
  return ergebnisse;
}
