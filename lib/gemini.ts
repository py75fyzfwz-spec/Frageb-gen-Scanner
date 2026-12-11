// Google Gemini als zweiter Anbieter: gleiche Regeln und gleiches Schema wie bei Claude (lib/fragebogen.ts).
// Läuft im Browser (GitHub-Pages-Version) und auf dem Server; nutzt nur fetch, kein SDK.
import { EXTRAKTION_SCHEMA, SYSTEM_PROMPT, USER_PROMPT, type Extraktion } from "./fragebogen";
import type { Ergebnis } from "./claude-typen";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export function istGemini(modell: string) {
  return modell.startsWith("gemini");
}

/** Wertet eine Seite (Base64-JPEG) mit Gemini aus. */
export async function geminiAuswerten(base64: string, modell: string, apiKey: string): Promise<Ergebnis & { status?: number }> {
  // Gemini meldet bei hoher Last oft kurz 503 oder 429: dann hier selbst ein paar Mal warten und neu versuchen.
  let ergebnis: Ergebnis & { status?: number } = { ok: false, fehler: "Nicht ausgewertet.", wiederholbar: true };
  for (let versuch = 0; versuch < 5; versuch++) {
    ergebnis = await einmal(base64, modell, apiKey);
    if (ergebnis.ok || !(ergebnis.status === 429 || ergebnis.status === 503)) break;
    await new Promise((r) => setTimeout(r, 2000 * 2 ** versuch));
  }
  return ergebnis;
}

async function einmal(base64: string, modell: string, apiKey: string): Promise<Ergebnis & { status?: number }> {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/jpeg", data: base64 } }, { text: USER_PROMPT }],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: EXTRAKTION_SCHEMA,
      thinkingConfig: { thinkingLevel: "low" },
    },
  };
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
  const daten = (await res.json()) as {
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    promptFeedback?: { blockReason?: string };
  };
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
