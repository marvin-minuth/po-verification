# SPEC: PO-Verification Showcase (ERP ↔ PDF Order Confirmation Matching)

> **Implementierungs-Spec.** Dieses Dokument ist so geschrieben, dass ein Modell (Opus/Sonnet) es ohne Rückfragen umsetzen kann. **Schritt 0 der Implementierung: diese Datei als `docs/SPEC.md` ins neue Repo kopieren** und dort bei Abweichungen fortschreiben.

---

## 1. Kontext & Ziel

Eigenständige Neuimplementierung eines realen ERP-Szenarios aus dem Holzhandel als Portfolio-Showcase. Das Szenario ist einem Prototyp nachempfunden, den ich in einem früheren Projekt begleitet habe; dieses Repo teilt mit dem Original keinen Code und keine Daten. Alle Lieferanten, Bestellungen und PDFs sind erfunden.

**Fachlicher Kern (aus dem Original, muss die Demo tragen):**
1. **"Human-like" Matching statt Feld-für-Feld:** ERP-Artikelbeschreibungen sind veraltet/unsauber, Maße stehen teils im Beschreibungstext statt in Feldern. Eine Position MATCHT, solange nichts auf der Bestätigung ihr widerspricht — abweichende Formulierung ist ok.
2. **Aggregat-Maße:** Bestätigung nennt z.T. nur ein Gesamtmaß (12 × 2,4 m Diele → "28.8 lm"), im ERP stehen Einzelpositionen → die KI muss rechnen und den Rechenweg zeigen.
3. **Die 7-Schritte-Kette:** Einkauf → ERP-Eintrag → Mail mit PDF kommt → Zuordnung zur Bestellung → Positions-Vergleich → alles ok = Auto-Bestätigung → Unstimmigkeit = Eskalation an Mitarbeiter (Mail + Review-Queue).

**Rahmen-Entscheidungen:** Mini-ERP mit eigener Web-UI · echter Mail-Eingang via Microsoft Graph · ~1 Woche gründlich (2–3h/Tag) · **alles Englisch** (Demo-Daten, UI, PDFs, Case Study).

**Demo-Anforderung:** Am Ende muss (a) ein zeigbares Ergebnis existieren und (b) der komplette Durchlauf **wiederholbar in einem Video** vorführbar sein (Reset-Skript, deterministische Fixtures).

---

## 2. Repo & Rahmen

**Neues eigenständiges Repo: `C:\Minuth Automation\products_services\po-verification\`** mit **eigenem Trigger.dev-Projekt** (neues Projekt im Dashboard anlegen, ID in `trigger.config.ts`). Nicht ins bestehende portfolio-project (anderes Runtime-Profil, eigene Run-Historie, eigenständiges Portfolio-Artefakt).

**Stack:** TypeScript strict (ES2022, NodeNext) · Trigger.dev SDK v4.4.3 · Zod v3 · Fastify v4 · better-sqlite3 · natives `fetch` für alle HTTP-Aufrufe (Repo-Konvention aus portfolio-project: keine Provider-SDKs) · tsx (Dev-Runner für den ERP-Server).

**Wiederverwendung aus `C:\Minuth Automation\products_services\portfolio-project\`** (Dateien KOPIEREN und anpassen, nicht importieren):

| Quelle | Verwendung |
|---|---|
| `src/trigger/shared/email.ts` | Vorlage für `graph.ts`: `getMsGraphToken()` (client_credentials) + `sendEmail()` übernehmen, erweitern (siehe §7) |
| `src/trigger/shared/env.ts` | `getEnv()`-Pattern 1:1 kopieren |
| `trigger.config.ts`, `tsconfig.json`, `.env.example` | Scaffold-Vorlage; **`maxDuration: 300`** statt 60 (Claude-PDF-Calls + Retries) |
| `_demo_trigger.mjs` | Muster für manuelles Task-Triggern via `tasks.trigger()` |
| `src/trigger/course-registration/process-registration.ts` | Referenz für `schemaTask` + Zod + mehrstufigen `run` mit `console.log`-Schritten + Summary-Rückgabe |

### Verzeichnisstruktur (vollständig)

```
po-verification/
  package.json
  tsconfig.json
  trigger.config.ts
  .env.example
  .gitignore                     (.env, data/, node_modules/, .trigger/)
  README.md                      (EN, siehe §13)
  docs/
    SPEC.md                      (diese Datei)
    case-study.md                (EN, siehe §13)
  src/
    erp/
      server.ts                  Fastify-Bootstrap: registriert Routen, static, SSE; Port 3000
      db.ts                      better-sqlite3: Öffnen, Schema-Init (CREATE TABLE IF NOT EXISTS), typed Query-Helper
      events.ts                  SSE-Broadcaster (Set<Reply>, broadcast(type, payload))
      routes/api.ts              REST-API (X-API-Key-geschützt), siehe §5
      routes/ui.ts               SSR-HTML-Seiten (Template-Strings), siehe §6
      public/style.css           Design-Tokens + Komponenten, siehe §6
      public/app.js              Vanilla-JS: EventSource + DOM-Updates
    trigger/
      po-verification/
        poll-inbox.ts            schedules.task, cron "* * * * *" → scanInbox()
        check-inbox-now.ts       schemaTask (leeres Objekt-Schema) → scanInbox(); Video-Pfad
        process-confirmation.ts  Kern-Processor, Algorithmus in §8
        rules.ts                 pure functions: decide(...), keine I/O
      shared/
        env.ts                   getEnv(key): string (wirft bei fehlendem Wert)
        graph.ts                 Graph-Client, siehe §7
        claude.ts                Claude-API-Wrapper, siehe §9
        erp-client.ts            typed fetch-Client für die ERP-REST-API
        prompts.ts               System-/User-Prompts + JSON-Schemas, siehe §10
        types.ts                 gemeinsame TS-Typen (ExtractionResult, LineVerdict, Decision, ...)
  templates/
    supplier-a.html              Baltic Pine Mills OÜ — klassisch/dicht (Tabelle mit Rahmen, Serif)
    supplier-b.html              Nordic Timber AB — modern/minimal (Sans, viel Weißraum)
    supplier-c.html              Alpine Wood Products GmbH — Fax-Ästhetik (Monospace) [Polish]
  scenarios/
    S1.json ... S7.json          (+ S8/S9 Polish), Format in §11
    expected.md                  generierte Regression-Checkliste
  scripts/
    generate-pdfs.mjs            Szenario-JSON + Template → fixtures/pdfs/<id>.pdf (Edge headless)
    seed.mjs                     ERP-Seite aller Szenarien in die SQLite schreiben
    reset-demo.mjs               DB-Datei löschen → seed → Hinweis-Ausgabe
    send-scenario.mjs            node scripts/send-scenario.mjs S3 → Mail mit PDF via Graph
  fixtures/
    pdfs/                        generierte PDFs, COMMITTED (byte-identische Video-Takes)
  data/                          Laufzeit (gitignored): erp.sqlite, pdfs/ (eingegangene PDFs)
```

### package.json

```json
{
  "name": "po-verification",
  "private": true,
  "type": "module",
  "scripts": {
    "erp": "tsx src/erp/server.ts",
    "dev": "npx trigger.dev@4.4.3 dev",
    "seed": "node scripts/seed.mjs",
    "reset": "node scripts/reset-demo.mjs",
    "pdfs": "node scripts/generate-pdfs.mjs",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@trigger.dev/sdk": "4.4.3",
    "better-sqlite3": "^11",
    "fastify": "^4",
    "zod": "^3"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7",
    "@types/node": "^20",
    "tsx": "^4",
    "typescript": "^5"
  }
}
```

`tsconfig.json`: wie portfolio-project (strict, target/lib ES2022, module NodeNext, moduleResolution NodeNext).

`trigger.config.ts`: neues Projekt-Ref, `dirs: ["./src/trigger"]`, `maxDuration: 300`, Retry-Defaults wie portfolio-project (`enabledInDev: false` prüfen/übernehmen).

### .env.example (vollständig)

```bash
# Trigger.dev (neues Projekt!)
TRIGGER_SECRET_KEY=

# Anthropic
ANTHROPIC_API_KEY=
# Default Opus 4.8; claude-sonnet-5 = kostenoptimierte Alternative (beide koennen PDF + Structured Outputs).
# Kosten/Dokument (2 Calls): Opus ~$0.10-0.20, Sonnet ~$0.03-0.06. Fuer den "<$0.05/doc"-Claim im README Sonnet waehlen. Marvins Entscheidung.
CLAUDE_MODEL=claude-opus-4-8

# Microsoft Graph (App-only, portfolio-Azure-App wiederverwenden)
AZURE_TENANT_ID=
AZURE_CLIENT_ID=
AZURE_CLIENT_SECRET=
PO_MAILBOX=po-inbox@minuth-automation.de      # Shared Mailbox = Eingang der Bestaetigungen
SUPPLIER_SENDER_USER_ID=                       # lizenziertes Konto; send-scenario.mjs sendet "als Lieferant" von hier
PURCHASING_EMAIL=marvin.minuth@minuth-automation.de   # Empfaenger Confirm-/Eskalations-Mails

# Mini-ERP
ERP_BASE_URL=http://localhost:3000
ERP_API_KEY=dev-local-key
ERP_DB_PATH=./data/erp.sqlite
ERP_PDF_DIR=./data/pdfs
```

---

## 3. Tag-1-Blocker (VOR allem Code prüfen/erledigen)

1. **Azure-App-Permission `Mail.ReadWrite` (Application) + Admin Consent** ergänzen (App hat vermutlich nur `Mail.Send`). Azure Portal → App Registrations → portfolio-App → API permissions. Ohne das kein Inbox-Read/PATCH.
2. **Shared Mailbox `po-inbox@minuth-automation.de`** im M365 Admin Center anlegen (lizenzfrei). Optional/Polish: `New-ApplicationAccessPolicy` (Exchange Online PowerShell), um die App auf dieses Postfach zu beschränken — als Least-Privilege-Punkt in README/Case Study erwähnen.
3. **`ANTHROPIC_API_KEY`** vorhanden? (console.anthropic.com → API Keys). Falls nicht: Marvin fragen/anlegen lassen.
4. **Neues Trigger.dev-Projekt** anlegen, `TRIGGER_SECRET_KEY` (dev) in `.env`.
5. **Spike (beweist das größte Risiko):** Wegwerf-Skript, das per Graph eine manuell an die Shared Mailbox gesendete Test-Mail listet und das PDF-Attachment als Datei speichert. Erst wenn das läuft, weiterbauen.

---

## 4. Datenmodell (SQLite, vollständige DDL)

`db.ts` führt beim Start aus (idempotent):

```sql
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_number TEXT NOT NULL UNIQUE,
  supplier_name TEXT NOT NULL,
  supplier_email TEXT NOT NULL,
  order_date TEXT NOT NULL,              -- ISO date
  expected_delivery TEXT,
  currency TEXT NOT NULL DEFAULT 'EUR',
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation'
    CHECK (status IN ('open','awaiting_confirmation','confirmed','needs_review')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  line_no INTEGER NOT NULL,
  sku TEXT NOT NULL,
  description TEXT NOT NULL,             -- ABSICHTLICH unsauber (Masse teils hier, alte Art.-Nr. etc.)
  dimensions TEXT,                       -- teils NULL, teils gefuellt — der fachliche Kern
  quantity REAL NOT NULL,
  unit TEXT NOT NULL,                    -- 'pcs' | 'm2' | 'lm'
  unit_price REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER REFERENCES purchase_orders(id),   -- NULL solange/falls nicht zugeordnet
  graph_message_id TEXT NOT NULL UNIQUE,          -- Idempotenz-Anker
  from_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  pdf_path TEXT NOT NULL,                         -- data/pdfs/<id>.pdf
  extracted_po_number TEXT,
  match_method TEXT CHECK (match_method IN ('po_number','llm_fallback','unmatched')),
  overall_result TEXT CHECK (overall_result IN ('auto_confirmed','escalated','unmatched')),
  processed_at TEXT
);

CREATE TABLE IF NOT EXISTS match_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  confirmation_id INTEGER NOT NULL REFERENCES confirmations(id),
  order_item_id INTEGER REFERENCES order_items(id),  -- NULL = Extra-Zeile aus dem PDF
  verdict TEXT NOT NULL CHECK (verdict IN
    ('match','match_with_notes','mismatch','missing_in_confirmation','extra_in_confirmation')),
  confidence TEXT NOT NULL CHECK (confidence IN ('high','medium','low')),
  reasoning TEXT NOT NULL,
  evidence TEXT,                          -- Zitat/Zahlen aus dem PDF
  calculation TEXT                        -- z.B. "12 pcs x 2.4 m = 28.8 lm — matches '28.8 lm'"
);

CREATE TABLE IF NOT EXISTS review_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  confirmation_id INTEGER NOT NULL REFERENCES confirmations(id),
  po_id INTEGER REFERENCES purchase_orders(id),
  reason TEXT NOT NULL CHECK (reason IN
    ('line_mismatch','missing_line','extra_line','price_deviation','unmatched_po','low_confidence','not_a_confirmation')),
  summary TEXT NOT NULL,                  -- 1-2 Saetze fuer Mail + Listen-UI
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution TEXT,                        -- 'approved' | 'rejected' + Freitext
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS order_events (   -- Timeline fuers UI
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  at TEXT NOT NULL DEFAULT (datetime('now')),
  actor TEXT NOT NULL,                    -- 'system' | 'ai' | 'user'
  text TEXT NOT NULL                      -- z.B. "Auto-confirmed by AI verification — 4/4 lines matched"
);
```

**Harte Regel:** Trigger.dev-Tasks greifen NIE direkt auf die SQLite-Datei zu (eigener Worker-Prozess, Locking-Gefahr). Ausschließlich über die REST-API. Das ist zugleich das Demo-Argument: "the automation talks to the ERP like any real integration — over its API."

---

## 5. Mini-ERP: REST-API-Kontrakt

Alle `/api/*`-Routen verlangen Header `X-API-Key: <ERP_API_KEY>` (sonst 401). UI-Routen (`/`, `/orders/*`, `/review/*`, `/files/*`, `/api/events`) ohne Auth (lokale Demo). Alle Bodies/Responses JSON.

| Methode + Pfad | Body | Response | Zweck |
|---|---|---|---|
| `GET /api/orders?status=...&po_number=...` | — | `{ orders: OrderSummary[] }` | Filter optional; `po_number` case-insensitiv, getrimmt |
| `GET /api/orders/:id` | — | `{ order, items[], events[], confirmations[] }` | Detail inkl. Positionen |
| `POST /api/orders/:id/confirm` | `{ confirmationId, note }` | `{ ok: true }` | Status → `confirmed`, order_event ('ai', note), SSE `order.updated` |
| `POST /api/orders/:id/escalate` | `{ confirmationId, reason, summary }` | `{ ok, reviewId }` | Status → `needs_review`, review_queue-Insert, order_event, SSE `order.updated` + `review.created` |
| `POST /api/confirmations` | `{ graphMessageId, fromAddress, subject, receivedAt, pdfBase64 }` | `201 { id }` oder `409 { id }` (Duplikat via UNIQUE graph_message_id) | PDF nach `ERP_PDF_DIR/<id>.pdf` schreiben, Row anlegen |
| `PATCH /api/confirmations/:id` | Teilupdate: `{ poId?, extractedPoNumber?, matchMethod?, overallResult?, processedAt? }` | `{ ok }` | Processor schreibt Zwischenstände |
| `POST /api/confirmations/:id/results` | `{ results: MatchResultInput[] }` | `{ ok }` | match_results bulk-insert (order_item_id via po_id+line_no aufgelöst; Extra-Zeilen mit order_item_id=null) |
| `GET /api/review-queue?status=open` | — | `{ items: ReviewItem[] }` | inkl. po_number, supplier, reason, summary |
| `POST /api/review/:id/resolve` | `{ resolution: 'approved'\|'rejected', note? }` | `{ ok }` | status → resolved; bei approved: Order → `confirmed`; bei rejected: Order bleibt `needs_review`, order_event; SSE `order.updated` |
| `GET /api/events` | — | SSE-Stream | Events: `order.updated {poId,status}`, `review.created {reviewId}`, `confirmation.processed {confirmationId,poId,result}` |
| `GET /files/:confirmationId` | — | `application/pdf` | PDF fürs Review-iframe |

`erp-client.ts` exportiert typed Wrapper: `findOrderByPoNumber`, `listOpenOrders`, `getOrder`, `createConfirmation`, `updateConfirmation`, `saveResults`, `confirmOrder`, `escalateOrder` — alle via `fetch(ERP_BASE_URL + ..., { headers: { "X-API-Key": ... } })`, werfen bei !ok (außer 409, das wird typisiert zurückgegeben).

---

## 6. Mini-ERP: UI

**Branding:** Fiktiver Betrieb **"Northgate Timber Supply Ltd."**, System-Titel **"TimberCore ERP — Purchasing"**. Muss im Video wie ein echtes internes System wirken, nicht wie eine Landingpage.

**Design-Tokens** (`public/style.css`, Marken-Design Dark + Teal + IBM Plex Sans):

```css
:root {
  --bg: #0f1519; --panel: #16202a; --panel-2: #1c2836; --border: #2a3a4a;
  --text: #e6edf3; --muted: #8b9bab; --teal: #2dd4bf; --teal-dim: #14b8a6;
  --amber: #fbbf24; --red: #f87171; --green: #34d399;
  font-family: "IBM Plex Sans", "Segoe UI", sans-serif;
}
```

Status-Badges: `open` grau · `awaiting confirmation` amber · `confirmed` teal · `needs review` rot. Monospace (`IBM Plex Mono`, fallback `Consolas`) für PO-Nummern/SKUs.

**Seiten (SSR via Template-Strings in `routes/ui.ts`):**

1. **`GET /` — Purchase Orders:** Kopfleiste (Logo-Text, Nav "Purchase Orders | Review Queue" mit Open-Counter-Badge), Tabelle: PO number, Supplier, Order date, Lines, Net total, Status-Badge. Zeile klickbar → Detail.
2. **`GET /orders/:id` — Order Detail:** Kopf (PO-Nr, Supplier, Datum, Status-Badge), Positions-Tabelle (line, SKU, description, dimensions, qty, unit, unit price, line total). Nach Verarbeitung: **Verdict-Badge pro Zeile** (✓ match teal, ✓ notes amber-outline, ✗ mismatch rot, — missing rot) mit aufklappbarem Detail (reasoning, evidence, calculation — `<details>`-Element). Darunter Timeline (order_events, neueste zuerst).
3. **`GET /review` — Review Queue:** Liste offener Eskalationen (PO, Supplier, Reason-Chip, Summary, Zeit) → Klick auf Item.
4. **`GET /review/:id` — Review Detail (Money-Shot):** Zweispaltig: links `<iframe src="/files/<confirmationId>">` (PDF), rechts ERP-Positionen mit Verdicts (mismatch/missing rot hervorgehoben, Evidence-Zitat darunter). Unten Buttons **"Approve anyway"** / **"Reject / contact supplier"** → `POST /api/review/:id/resolve` (fetch aus `app.js`).

**Live-Update (`public/app.js`):** `new EventSource("/api/events")`. Bei `order.updated`: falls die Zeile/Seite die PO zeigt → Badge-Klasse tauschen + kurze Highlight-Animation (CSS transition), bei Detailseite zusätzlich `location.reload()` nach 800 ms (lädt Verdicts nach — einfach und robust). Bei `review.created`: Nav-Counter hochzählen. Kein Framework, ~50 Zeilen.

---

## 7. Microsoft Graph (`shared/graph.ts`)

Aus `email.ts` übernehmen: `getMsGraphToken()` — `POST https://login.microsoftonline.com/{AZURE_TENANT_ID}/oauth2/v2.0/token`, Form-Body `client_id, client_secret, grant_type=client_credentials, scope=https://graph.microsoft.com/.default`.

**Neue Funktionen** (alle mit Bearer-Token, Basis `https://graph.microsoft.com/v1.0`):

```ts
listUnprocessedMails(mailbox: string): Promise<MailHeader[]>
// GET /users/{mailbox}/mailFolders/Inbox/messages
//   ?$filter=isRead eq false and hasAttachments eq true
//   &$select=id,subject,from,receivedDateTime&$top=25
// $filter-Werte URL-encoden. Rueckgabe: { id, subject, from: {emailAddress:{address}}, receivedDateTime }

getPdfAttachment(mailbox: string, messageId: string): Promise<{ name: string; contentBytes: string } | null>
// GET /users/{mailbox}/messages/{messageId}/attachments
// erstes Attachment mit "@odata.type" === "#microsoft.graph.fileAttachment"
//   && (contentType === "application/pdf" || name.toLowerCase().endsWith(".pdf"))
// contentBytes ist base64 (< 3 MB direkt enthalten — reicht fuer unsere PDFs). Kein PDF → null.

markMail(mailbox: string, messageId: string, category: string): Promise<void>
// PATCH /users/{mailbox}/messages/{messageId}
// Body: { isRead: true, categories: [category] }   // "po-verify/picked-up" | "po-verify/processed" | "po-verify/skipped"

sendEmail(opts: { fromUserId: string; to: string; subject: string; bodyHtml: string;
                  attachments?: { name: string; contentBytes: string }[] }): Promise<void>
// POST /users/{fromUserId}/sendMail — wie email.ts, plus:
// message.attachments = [{ "@odata.type": "#microsoft.graph.fileAttachment",
//                          name, contentType: "application/pdf", contentBytes }]
```

**Idempotenz dreifach:** (1) `idempotencyKey: messageId` beim `tasks.trigger`, (2) UNIQUE `graph_message_id` in der DB (harte Garantie, 409-Pfad), (3) `isRead`/Kategorie in Graph (Poll-Filter).

---

## 8. Trigger.dev-Tasks

### 8.1 `scanInbox()` (geteilte Funktion in `graph.ts` oder eigenem Modul)

```
token = getMsGraphToken()
mails = listUnprocessedMails(PO_MAILBOX)
for mail of mails:
  await processOrderConfirmation.trigger({ messageId: mail.id }, { idempotencyKey: mail.id })
  await markMail(PO_MAILBOX, mail.id, "po-verify/picked-up")
return { found: mails.length }
```

### 8.2 `poll-inbox.ts` — `schedules.task`, cron `* * * * *`, timezone egal. Ruft `scanInbox()`. (In dev feuert der Cron nur bei laufender CLI — für die Demo ok; bei Cloud-Deploy auf `*/5` entschärfen.)

### 8.3 `check-inbox-now.ts` — `schemaTask` mit `z.object({})`. Ruft `scanInbox()`. **Das ist der verlässliche Video-Pfad** (Dashboard-Button oder `_demo_trigger.mjs`-Muster).

### 8.4 `process-confirmation.ts` — `schemaTask({ id: "process-order-confirmation", schema: z.object({ messageId: z.string() }), retry: { maxAttempts: 3 } })`

Algorithmus (jeder Schritt mit `console.log`):

```
 1. token = getMsGraphToken()
    pdf = getPdfAttachment(PO_MAILBOX, messageId)
    Mail-Metadaten holen: GET /users/{mb}/messages/{id}?$select=subject,from,receivedDateTime
    if (!pdf): markMail(..., "po-verify/skipped"); return { result: "skipped_no_pdf" }

 2. conf = erpClient.createConfirmation({ graphMessageId: messageId, fromAddress, subject,
                                          receivedAt, pdfBase64: pdf.contentBytes })
    if (conf.duplicate /* 409 */): return { result: "skipped_duplicate", confirmationId: conf.id }

 3. extraction = claude.extract(pdf.contentBytes)                     // Call 1, §9/§10
    if (extraction.document_type !== "order_confirmation"):
       erpClient.updateConfirmation(conf.id, { matchMethod: "unmatched", overallResult: "unmatched", processedAt: now })
       erpClient: review_queue-Eintrag via escalateOrder ist PO-gebunden → stattdessen direkter
       POST /api/confirmations/:id/escalate-unmatched  ——> VEREINFACHUNG: eigene Route
       (siehe Hinweis unten*) + Eskalations-Mail; markMail processed; return

 4. PO-Zuordnung:
    order = extraction.po_number ? erpClient.findOrderByPoNumber(normalize(extraction.po_number)) : null
    matchMethod = order ? "po_number" : null
    if (!order):
       open = erpClient.listOpenOrders()          // status = awaiting_confirmation
       fb = claude.fallbackMatch(extraction, open)  // Call 1b, §10
       if (fb.matched_po_number && fb.confidence === "high"):
          order = erpClient.findOrderByPoNumber(fb.matched_po_number); matchMethod = "llm_fallback"
    if (!order):
       updateConfirmation(unmatched); Eskalation reason "unmatched_po" (Route wie *); Mail; markMail; return

 5. erpClient.updateConfirmation(conf.id, { poId: order.id, extractedPoNumber: extraction.po_number, matchMethod })
    verification = claude.verify(pdf.contentBytes, order)             // Call 2, §9/§10

 6. decision = rules.decide(verification, extraction, order)          // §8.5

 7. erpClient.saveResults(conf.id, verification → MatchResultInput[])

 8. if (decision.action === "confirm"):
       erpClient.confirmOrder(order.id, conf.id, decision.note)
       sendEmail(to: PURCHASING_EMAIL, subject: `✔ ${order.po_number} auto-confirmed — ${decision.note}`,
                 bodyHtml: Zusammenfassungstabelle der Verdicts)
    else:
       { reviewId } = erpClient.escalateOrder(order.id, conf.id, decision.reason, decision.summary)
       sendEmail(to: PURCHASING_EMAIL, subject: `⚠ ${order.po_number} needs review — ${decision.reason}`,
                 bodyHtml: Summary + Link `${ERP_BASE_URL}/review/${reviewId}`)

 9. erpClient.updateConfirmation(conf.id, { overallResult, processedAt })
    markMail(PO_MAILBOX, messageId, "po-verify/processed")
    return { result, poNumber, verdicts: counts }
```

\* **Unmatched-Eskalation:** Da `review_queue.po_id` NULL sein darf, eine Route `POST /api/confirmations/:id/escalate-unmatched { reason, summary }` ergänzen, die nur den review_queue-Eintrag (po_id NULL) anlegt + SSE `review.created` sendet. Review-Detail rendert dann PDF links, rechts "No matching purchase order found" + Extraktions-Ergebnis.

Fehler in einem Schritt → Exception werfen → Trigger.dev-Retry (Idempotenz schützt: Schritt 2 liefert beim Retry 409 → weiter mit vorhandener confirmationId statt Abbruch; dafür bei 409 die bestehende Row laden und fortsetzen, falls `processed_at IS NULL`).

### 8.5 `rules.ts` (pure, deterministisch — Operator-Prinzip: KI liest nur, Regeln entscheiden)

```ts
const TOLERATED_EXTRAS = [/pallet/i, /packaging/i, /deposit/i];   // konfigurierbare Konstante
const PRICE_TOLERANCE = 0.01;                                     // 1 % Netto-Gesamt

function decide(verification, extraction, order): Decision {
  const bad = verdicts.filter(v => v.verdict === "mismatch" || v.verdict === "missing_in_confirmation");
  const extras = verification.extra_confirmation_lines.filter(e => !TOLERATED_EXTRAS.some(rx => rx.test(e.description)));
  const lowConf = verdicts.filter(v => v.confidence === "low");
  const erpNet = sum(order.items: quantity * unit_price);
  const priceDelta = extraction.totals?.net != null ? Math.abs(extraction.totals.net - erpNet) / erpNet : 0;

  // Prioritaet der Eskalationsgruende:
  if (bad.some(missing))        → escalate("missing_line", summary)
  if (bad.some(mismatch))       → escalate("line_mismatch", summary)
  if (extras.length)            → escalate("extra_line", summary)
  if (priceDelta > PRICE_TOLERANCE) → escalate("price_deviation", `Net total on confirmation deviates ${(priceDelta*100).toFixed(1)}% from PO`)
  if (lowConf.length)           → escalate("low_confidence", summary)
  → confirm(note: `${nMatch}/${nTotal} lines verified` + (notes ? `, ${nNotes} with notes` : ""))
}
```

`summary` immer 1–2 englische Sätze mit der konkretesten Zahl (z.B. `"Line 2: confirmation states 10 pcs, PO ordered 12 pcs."`).

---

## 9. Claude-API (`shared/claude.ts`)

Natives `fetch` (Repo-Konvention), kein SDK. Ein generischer Aufruf:

```ts
async function callClaude<T>(opts: {
  system: string;
  userText: string;
  pdfBase64?: string;            // base64 OHNE Zeilenumbrueche
  schema: object;                // JSON Schema (additionalProperties:false ueberall, alle Felder required)
  zod: z.ZodType<T>;             // Zweitvalidierung
}): Promise<T>
```

Request:

```http
POST https://api.anthropic.com/v1/messages
x-api-key: {ANTHROPIC_API_KEY}
anthropic-version: 2023-06-01
content-type: application/json
```

```jsonc
{
  "model": "{CLAUDE_MODEL}",          // Default claude-opus-4-8; claude-sonnet-5 als Kosten-Option (§2 .env)
  "max_tokens": 8000,
  "thinking": { "type": "adaptive" }, // beide Modelle ok; KEINE temperature/top_p/top_k senden (400 auf Opus 4.8/Sonnet 5)
  "system": "...",
  "messages": [{ "role": "user", "content": [
    { "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": "<pdfBase64>" } },
    { "type": "text", "text": "<userText>" }
  ]}],
  "output_config": { "format": { "type": "json_schema", "schema": { ... } } }
}
```

Antwort-Handling: erster `content`-Block mit `type === "text"` → `JSON.parse` → Zod-Validierung. Bei `stop_reason === "max_tokens"` → Error werfen (Retry). Bei `stop_reason === "refusal"` → Error mit Klartext (sollte hier nie auftreten). HTTP 429/5xx/529 → Error werfen, Trigger.dev-Retry übernimmt Backoff. JSON-Schema-Einschränkungen beachten: kein `minimum`/`maxLength` etc., `additionalProperties: false` an jedem Objekt, alles in `required`.

Exportierte Funktionen: `extract(pdfBase64)`, `fallbackMatch(extraction, openOrders)` (ohne PDF — nur Text), `verify(pdfBase64, order)`.

---

## 10. Prompts + Schemas (`shared/prompts.ts`) — vollständige Texte

### 10.1 Call 1 — Extraktion

**System:**
```
You are a precise document parser for a timber trading company's purchasing department.
You read supplier order confirmations (PDF) and extract their content verbatim.
You never judge or compare — you only read what is on the document.
If a value is not present on the document, return null for it. Never invent values.
```

**User-Text (nach dem PDF-Block):**
```
Extract the content of this document. Rules:
- document_type: "order_confirmation" if this is a supplier order confirmation
  (Auftragsbestätigung / order acknowledgement), otherwise "other".
- po_number: the customer purchase order reference the supplier quotes
  (labels vary: "Your order", "Your ref.", "PO", "Order no."). Null if absent.
- line_items: one entry per printed line item, in document order.
  dimensions_text: any size/measure info as printed (e.g. "25x150x3000 mm", "28.8 lm total").
- totals.net: the net total (excluding VAT) if printed.
```

**JSON-Schema (Extraktion):**
```jsonc
{ "type": "object", "additionalProperties": false,
  "required": ["document_type","po_number","supplier_name","confirmation_number","expected_delivery","line_items","totals"],
  "properties": {
    "document_type": { "type": "string", "enum": ["order_confirmation","other"] },
    "po_number": { "type": ["string","null"] },
    "supplier_name": { "type": ["string","null"] },
    "confirmation_number": { "type": ["string","null"] },
    "expected_delivery": { "type": ["string","null"] },
    "line_items": { "type": "array", "items": { "type": "object", "additionalProperties": false,
      "required": ["position","description","quantity","unit","unit_price","line_total","dimensions_text"],
      "properties": {
        "position": { "type": "integer" }, "description": { "type": "string" },
        "quantity": { "type": ["number","null"] }, "unit": { "type": ["string","null"] },
        "unit_price": { "type": ["number","null"] }, "line_total": { "type": ["number","null"] },
        "dimensions_text": { "type": ["string","null"] } } } },
    "totals": { "type": "object", "additionalProperties": false,
      "required": ["net","currency"],
      "properties": { "net": { "type": ["number","null"] }, "currency": { "type": ["string","null"] } } }
  } }
```

### 10.2 Call 1b — Fallback-Zuordnung (nur Text, kein PDF)

**System:** wie 10.1, Zusatz: `You match an extracted order confirmation to one of our open purchase orders.`

**User-Text:** Extraktions-JSON + kompakte Liste offener POs (`po_number, supplier_name, order_date, net_total, items: "qty x description"`-Zeilen), dann:
```
Which open purchase order does this confirmation belong to?
Only answer with high confidence if supplier, line items and totals clearly point to exactly one PO.
If two or more POs are plausible, or none fits, return null.
```

**Schema:** `{ matched_po_number: string|null, confidence: enum[high,medium,low], reasoning: string }` (gleiches Strictness-Muster).

### 10.3 Call 2 — Verifikation (Herzstück)

**System:**
```
You verify a supplier order confirmation (the attached PDF) against a purchase order
from our ERP system (provided as JSON).

Context you must know about our ERP data:
- Item descriptions in our ERP are often outdated or worded differently than the
  supplier's catalog text. Dimensions sometimes appear inside the description text
  instead of the dedicated dimensions field.
- A line MATCHES if nothing on the confirmation contradicts it. Different wording,
  abbreviations, reordered dimension figures or old article numbers are fine.
- Use verdict "match_with_notes" when the line matches but you had to interpret
  something (reworded description, derived quantity, unit conversion).
- The confirmation may aggregate quantities: e.g. we ordered 12 pieces of a 2.4 m
  board and the confirmation shows one line "28.8 lm". Recalculate such aggregates
  (quantity x piece length/area) and show the calculation.
- Report "mismatch" ONLY on an actual contradiction: wrong quantity, wrong dimensions,
  wrong product type, or a different unit price for the same item.
- Report "missing_in_confirmation" if an ERP line does not appear on the confirmation
  at all, directly or aggregated.
- List confirmation lines that do not correspond to any ERP line under
  extra_confirmation_lines (e.g. surcharges, added products).
- Always quote the exact evidence from the PDF (figures, description fragment).
  When you derive a quantity, fill "calculation" with the arithmetic; otherwise null.
- Confidence: "high" when the evidence is unambiguous, "medium" when interpretation
  was needed, "low" when you are unsure. Never inflate confidence.
```

**User-Text:**
```
Purchase order from our ERP:
<JSON: { po_number, supplier_name, currency, items: [{ line_no, sku, description, dimensions, quantity, unit, unit_price }] }>

Verify every ERP line against the attached confirmation. Return one verdict per ERP line
(erp_line_no must cover every line exactly once), plus any extra confirmation lines.
```

**JSON-Schema (Verifikation):**
```jsonc
{ "type": "object", "additionalProperties": false,
  "required": ["line_verdicts","extra_confirmation_lines","overall_notes"],
  "properties": {
    "line_verdicts": { "type": "array", "items": { "type": "object", "additionalProperties": false,
      "required": ["erp_line_no","verdict","confidence","reasoning","evidence","calculation"],
      "properties": {
        "erp_line_no": { "type": "integer" },
        "verdict": { "type": "string", "enum": ["match","match_with_notes","mismatch","missing_in_confirmation"] },
        "confidence": { "type": "string", "enum": ["high","medium","low"] },
        "reasoning": { "type": "string" },
        "evidence": { "type": ["string","null"] },
        "calculation": { "type": ["string","null"] } } } },
    "extra_confirmation_lines": { "type": "array", "items": { "type": "object", "additionalProperties": false,
      "required": ["description","quantity","unit_price","note"],
      "properties": { "description": { "type": "string" }, "quantity": { "type": ["number","null"] },
        "unit_price": { "type": ["number","null"] }, "note": { "type": "string" } } } },
    "overall_notes": { "type": ["string","null"] }
  } }
```

Plausibilitäts-Check im Code: `line_verdicts` muss jede `line_no` der Order genau einmal enthalten, sonst Error → Retry.

---

## 11. Szenarien, Produkte, Mock-PDFs

### 11.1 Produktkatalog (fiktiv, konsistent über alle Szenarien)

| SKU | ERP-Beschreibung (absichtlich unsauber) | dimensions-Feld | unit | unit_price € |
|---|---|---|---|---|
| OAK-PLK-25 | `Oak plank grade AB - 25x150, L=3000 (old art. E-4471)` | NULL (Maße im Text!) | pcs | 48.50 |
| SPR-KVH-60 | `KVH structural timber spruce NSi` | `60x120x5000 mm` | pcs | 21.90 |
| LAR-DCK-28 | `Larch decking board, smooth` | `28x145x2400 mm` | pcs | 19.75 |
| OSB3-18 | `OSB/3 board (formerly "OSB Verlegeplatte")` | `18x1250x2500 mm` | pcs | 24.10 |
| BIR-PLY-15 | `Birch plywood BB/BB 15mm 1500x3000` | NULL | pcs | 67.80 |

Lieferanten: **A = Baltic Pine Mills OÜ** (baltic.pine@…, klassisch/dicht), **B = Nordic Timber AB** (orders@nordic…, modern), **C = Alpine Wood Products GmbH** (Fax-Stil, Polish). PDF-Beschreibungen weichen bewusst ab (Katalogtext des Lieferanten), z.B. OAK-PLK-25 auf dem PDF: `European Oak Plank 25 x 150 x 3000 mm, grade A/B, kiln dried`.

### 11.2 Szenario-Matrix (Fixture = 1 PO im Seed + 1 PDF + expected)

| # | PO | Lieferant/Template | Delta PDF vs. ERP | Erwartet | Prio |
|---|---|---|---|---|---|
| S1 | PO-2026-0141 | A | keins (nur Katalog-Wording) | Auto-Confirm, alle `match`/`match_with_notes` | MVP |
| S2 | PO-2026-0142 | B | stark umformulierte Beschreibungen; ERP-Maße nur im Text (OAK-PLK-25, BIR-PLY-15) | Auto-Confirm, `match_with_notes` | MVP |
| S3 | PO-2026-0143 | A | **Aggregat:** ERP 12 × LAR-DCK-28 (2.4 m) à 19.75 → PDF EINE Zeile `Siberian larch decking 28x145 — 28.8 lm total` à 9.875 €/lm (= 284.40 gesamt, identisch) | Auto-Confirm, `match_with_notes` + `calculation: "12 x 2.4 m = 28.8 lm"` — **Wow-Moment** | MVP |
| S4 | PO-2026-0144 | B | eine Position 10 statt 12 pcs (Rest identisch) | Eskalation `line_mismatch` | MVP |
| S5 | PO-2026-0145 | A | eine ERP-Position fehlt komplett auf dem PDF | Eskalation `missing_line` | MVP |
| S6 | PO-2026-0146 | B | unit price einer Position +8 % (48.50 → 52.40) | Eskalation `line_mismatch`/`price_deviation` | MVP |
| S7 | PO-2026-0147 | A | PDF nennt `PO-2026-9999` (existiert nicht); Positionen passen zu keiner offenen PO eindeutig | Eskalation `unmatched_po` | MVP |
| S8 | PO-2026-0148 | C | Extra-Zeile `EUR-pallet deposit 2 x 9.50` (toleriert) UND Variante S8b mit Extra-Produktzeile (nicht toleriert) | S8 Auto-Confirm / S8b Eskalation `extra_line` | Polish |
| S9 | PO-2026-0149 | C | keine PO-Nr. auf dem PDF, Inhalt passt eindeutig zu genau einer offenen PO | `llm_fallback` → Auto-Confirm | Polish |

Jede PO: 3–5 Positionen aus dem Katalog, Bestelldatum Juli 2026, plausible Summen. Deltas DEUTLICH wählen (10 vs. 12, +8 %) — keine Grenzfälle, sonst LLM-Varianz im Video.

### 11.3 Szenario-JSON-Format (`scenarios/S3.json`)

```jsonc
{
  "id": "S3",
  "template": "supplier-a",
  "erp": {                                    // liest seed.mjs
    "po_number": "PO-2026-0143",
    "supplier_name": "Baltic Pine Mills OÜ",
    "supplier_email": "orders@balticpinemills.example",
    "order_date": "2026-07-08",
    "items": [
      { "line_no": 1, "sku": "LAR-DCK-28", "description": "Larch decking board, smooth",
        "dimensions": "28x145x2400 mm", "quantity": 12, "unit": "pcs", "unit_price": 19.75 },
      { "line_no": 2, "sku": "SPR-KVH-60", "description": "KVH structural timber spruce NSi",
        "dimensions": "60x120x5000 mm", "quantity": 8, "unit": "pcs", "unit_price": 21.90 }
    ]
  },
  "pdf": {                                    // liest generate-pdfs.mjs
    "confirmation_no": "AB-2026-77812",
    "date": "2026-07-10",
    "customer_po": "PO-2026-0143",            // null bei S9, "PO-2026-9999" bei S7
    "lines": [
      { "description": "Siberian larch decking 28x145 mm, smooth — 28.8 lm total",
        "quantity": 28.8, "unit": "lm", "unit_price": 9.875, "line_total": 284.40 },
      { "description": "KVH spruce 60x120x5000, strength graded",
        "quantity": 8, "unit": "pcs", "unit_price": 21.90, "line_total": 175.20 }
    ],
    "net_total": 459.60
  },
  "mail": {
    "subject": "Order confirmation AB-2026-77812 — your order PO-2026-0143",
    "body": "Dear customer, please find attached our order confirmation. Kind regards, Baltic Pine Mills OÜ"
  },
  "expected": {                                // fuer expected.md
    "overall": "auto_confirmed",
    "line_verdicts": { "1": "match_with_notes (calculation 12 x 2.4 = 28.8 lm)", "2": "match|match_with_notes" }
  }
}
```

### 11.4 Templates + Generator

- Templates: statisches HTML mit `{{key}}`-Platzhaltern + `<!-- LINES -->`-Marker, den der Generator durch gerenderte `<tr>`-Zeilen ersetzt. A5/A4-tauglich, eingebettete Fonts nur System-Stacks (keine Webfonts → Rendering-Konsistenz). Jedes Template optisch klar unterscheidbar (siehe Lieferanten-Personas).
- `generate-pdfs.mjs`: pro Szenario HTML in Temp-Datei rendern → Edge headless:
  `msedge --headless --disable-gpu --no-pdf-header-footer --print-to-pdf="fixtures/pdfs/<id>.pdf" "file:///<tmp>.html"`
  (Edge-Pfad prüfen: `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`, fallback `Program Files`). Zusätzlich `expected.md` aus allen `expected`-Blöcken generieren (Tabelle: Szenario | erwartet | Haken-Spalte).
- **PDFs committen** (`fixtures/pdfs/`) → byte-identische, reproduzierbare Takes.

### 11.5 Skripte

- `seed.mjs`: liest alle `scenarios/*.json`, insertet `erp`-Teil (Status `awaiting_confirmation`), direkt via better-sqlite3 (Skript läuft im selben Prozessraum wie der Server NICHT — Server vorher stoppen ODER seed über die API… **Entscheidung: seed/reset nur bei gestopptem ERP-Server laufen lassen, im Skript dokumentieren**; einfachste robuste Lösung).
- `reset-demo.mjs`: `data/erp.sqlite` + `data/pdfs/*` löschen → `seed.mjs` ausführen → Konsolen-Hinweis: "Optional: Inbox der Shared Mailbox leeren/als gelesen markieren für saubere Takes."
- `send-scenario.mjs S3`: lädt `scenarios/S3.json` + `fixtures/pdfs/S3.pdf` (base64) → `sendEmail({ fromUserId: SUPPLIER_SENDER_USER_ID, to: PO_MAILBOX, subject: mail.subject, bodyHtml: mail.body, attachments: [...] })`. Intern im Tenant = sofortige Zustellung, kein Spam.

---

## 12. E-Mail-Templates (an PURCHASING_EMAIL)

**Auto-Confirm:** Subject `✔ PO-2026-0143 auto-confirmed (4/4 lines verified)`. Body: kleine HTML-Tabelle (line, verdict, note/calculation), Footer "Verified automatically by PO-Verify · <Link ERP-Order-Detail>".

**Eskalation:** Subject `⚠ PO-2026-0144 needs review — quantity mismatch`. Body: Summary-Satz aus rules.ts, rot markierte Problemzeile(n), Button/Link `Review now → ${ERP_BASE_URL}/review/${reviewId}`.

Beide im gleichen Dark/Teal-Look ist unnötig — E-Mails schlicht/hell halten (Zustellbarkeit/Outlook-Rendering), nur Teal-Akzentfarbe.

---

## 13. Deliverables über Code hinaus

1. **README.md (EN):** Hero-Absatz (was + warum), Architektur-ASCII/Diagramm, die 7 Schritte, Szenario-Matrix, "Why not field-by-field matching" (Kern-Story!), Setup, Demo-Runbook (reset → send-scenario → check-inbox-now), Kosten pro Dokument (Zahl je nach Modellwahl, §2), Framing: **"Rebuilt from a client prototype. All data in this repo is synthetic."**
2. **docs/case-study.md (EN):** Problem → failed textbook approach → human-like approach → result. Mit Hook-Zahlen ("80 % auto-verified, minutes → seconds") und Disclaimer "rebuild with synthetic data".
3. **Demo-Video (3–4 Min), Drehbuch:**
   - Setup (20s): Order-Liste, 3 POs awaiting; PO-Detail mit unsauberen Beschreibungen zeigen.
   - S3 Happy Path (60s): `send-scenario S3` → Outlook Web zeigt Mail, PDF kurz öffnen ("only one total measure, no piece count") → `check-inbox-now` im Trigger-Dashboard → Terminal-Logs → **Badge flippt live auf Confirmed** → Order-Detail: Verdicts + Rechenweg "12 × 2.4 m = 28.8 lm ✓" → Confirm-Mail trifft ein.
   - S4 Eskalation (60–90s): gleicher Lauf → Badge "Needs review", Queue-Counter springt, Eskalations-Mail → Review-Screen: PDF links, rote Zeile rechts mit Evidence → "Reject / contact supplier".
   - Abbinder (20s): Trigger.dev-Runs ("runs unattended on a schedule"), Kosten-Zahl.
   - Vor jedem Take: `npm run reset`, alle Szenarien 1× per `expected.md` durchklicken (LLM-Stabilität).
4. **2 Marken-Diagramme** (Dark+Teal): (a) 7-Schritte-Flow, (b) Confirm/Escalate-Entscheidungslogik.

---

## 14. Meilensteine (~1 Woche, 2–3h/Tag) mit Abnahme-Kriterien

| M | Tag | Inhalt | Abnahme |
|---|---|---|---|
| M0 | 1 | §3 komplett: Azure-Permission, Shared Mailbox, Anthropic-Key, Trigger-Projekt, Repo-Scaffold, **Graph-Spike** | Test-Mail-PDF landet als Datei auf Platte |
| M1 | 2 | Walking Skeleton: S1-PDF (1 Template roh), Schema+Seed (1 PO), `claude.ts` + `verify()`, Prozessor-Rumpf E2E (DB-Zugriff übergangsweise direkt) | 1 kompletter Durchlauf Mail→Claude→Status confirmed, Verdicts im Log |
| M2 | 3 | ERP sauber: Fastify-API komplett (§5), Tasks auf `erp-client` umgestellt, Basis-UI (Liste+Detail+Badges), poll+check-now, Idempotenz dreifach | Doppelt gesendete Mail erzeugt keinen zweiten Eintrag; UI zeigt Statuswechsel |
| M3 | 4 | Generator + Templates A/B, Szenarien S1–S7, Extraktion + Fallback (Call 1/1b), `rules.ts` + Eskalations-Pfad + beide Mail-Templates, seed/reset/send-scenario final | Alle 7 Szenarien laufen automatisch mit erwartetem Ergebnis (expected.md grün) |
| M4 | 5 | Review-UI (PDF-iframe side-by-side, resolve), SSE-Live-Update, Branding-Politur, Regression-Lauf | Badge flippt ohne Reload; Review-Flow klickbar bis resolved |
| M5 | 6 | Demo-Proben: Reset-Loop, kompletter Take 2–3× trocken, LLM-Stabilität (Szenarien mehrfach), Testaufnahme | 2 aufeinanderfolgende Takes mit identischem Ergebnis |
| M6 | 7 | README, case-study.md, Diagramme, finale Aufnahme; Puffer | Showcase-Material vollständig (Text EN + Bilder + Video) |

---

## 15. Risiken / Guardrails

1. **Graph `Mail.ReadWrite` fehlt** → M0 zuerst; ohne das steht alles.
2. **SQLite cross-process** → Tasks nur via REST; seed/reset nur bei gestopptem Server.
3. **LLM-Varianz im Take** → deutliche Deltas, Szenarien vor Aufnahme mehrfach laufen lassen, PDFs als Fixtures committed.
4. **Cron nur bei laufender Dev-CLI** → `check-inbox-now` ist der Video-Pfad; Cron ist Kulisse/Deploy-Story.
5. **Kein `temperature` senden** (400 auf Opus 4.8/Sonnet 5); `thinking` nur als `{type:"adaptive"}`.
6. **Scope-Creep UI** → Kulisse: kein Auth-System, kein Order-Editing, keine Pagination; M4-Timebox hart.
7. **Öffentliches Repo:** `.env`/`data/` gitignored, keine Tenant-/Mailbox-IDs hardcoden (alles über env), synthetische Daten-Disclaimer im README.
8. **Sprint-Guardrail:** Showcase läuft parallel zur täglichen Proposal-Motion (3–5/Tag), kannibalisiert sie nicht (current-priorities #7).

---

## 16. Verifikation (End-to-End)

- **Szenario-Regression:** `npm run reset` → für jedes S1–S7: `node scripts/send-scenario.mjs S<n>` → `check-inbox-now` triggern → Ergebnis gegen `scenarios/expected.md` abhaken (ERP-Status, Verdicts inkl. calculation bei S3, review_queue-Reason, Mail im Postfach).
- **Idempotenz:** dieselbe Szenario-Mail zweimal verarbeiten (Task mit gleicher messageId manuell erneut triggern) → 409-Pfad, kein Duplikat, kein zweiter Mail-Versand.
- **Kein-PDF-Fall:** Mail ohne Anhang bzw. mit PNG-Anhang → `skipped`, Kategorie `po-verify/skipped`, kein DB-Eintrag.
- **UI live:** Während eines Laufs Order-Liste offen halten → Badge-Flip via SSE ohne manuellen Reload sichtbar.
- **Review-Flow:** S4 eskalieren → Review-Detail öffnen (PDF sichtbar, rote Zeile mit Evidence) → "Approve anyway" → Order wird `confirmed`, Timeline-Eintrag `user`.
- **Video-Tauglichkeit:** kompletter Take 2× hintereinander mit `reset` dazwischen → identisches Verhalten.
- **Typecheck:** `npm run typecheck` grün.
