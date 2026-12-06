# Data architecture — Griever Guidance

Companion to `README.md`. The README describes what the twenty screens *are*; this document
describes where their data lives, what shape it has, and how it gets to a server and back.

**Posture: local-authoritative today, but offline is no longer a requirement.** Since 2026-10-30 (#385) C5 (offline-first) is dropped for the whole product: offline is tech debt, and last saved wins. Existing offline behaviour (mobile, the flag-off web send flow) stays as built until a ticket changes it; nothing new needs to work offline. The device is the source of truth for the session
the user is working in. The server is a backup and a hand-off mechanism between that user's own
devices and, for person details, the owner's members — never a gatekeeper. Existing flows do not block on a network round-trip, and nothing new has to meet that bar (C5 dropped). This follows
directly from the product's central promise, printed on three screens: *"Everything is saved as you
go. You can stop and come back."*

**Settled with the product owner (Sep 2026).** Account before session, always — sign-up needs a
connection, everything after it works offline. Contacts never leave the device, and a device without
them does not restore a session. Deleted sessions soft-delete and hard-purge at 90 days. Previous
sessions are openable by swapping in. C3's checklist ticks persist, silently, per *account*.

---

## 1. Storage layers on the device

Three stores, each with one job. Do not spread the same data across two of them.

| Store | Holds | Why |
| --- | --- | --- |
| `localStorage` | Pointers and tiny scalars only: `gg.userId`, `gg.activeSessionId`, `gg.syncCursor`, `gg.authProvider`, `gg.lastSyncAt`, `gg.cmsChecklistPanel.v1` (`'shown'` \| `'hidden'`: the checklist panel, WEB-9; round 1 assumption, #385 B2), `gg.cmsPhoneNudge.v2` (a JSON array of the section names whose phone nudge was dismissed on this device, e.g. `["announcement"]`: per device, for every person, never synced; a section's entry is cleared when its Mark as ready toggle is pressed, #761; WEB-13. The old `gg.cmsPhoneNudge.v1` is never read and is removed on the first write), `gg.introSeen.v1` (`'1'` once the editor has decided whether to show the first-visit guide, WEB-17: per browser, never synced, cleared with the other `gg.*` keys by Remove everything from this device) | Synchronous read at boot. The app must know *which* session to hydrate before the first paint, without awaiting IndexedDB. |
| **IndexedDB** (`gg` database) | `sessions` (the active session document), `contacts`, `outbox`, `sendJobs`, `attachments` | Structured, large, transactional. The session document is a nested object; localStorage would mean re-serializing the whole thing on every keystroke. |
| IndexedDB, account-scoped | `account` store: `checklistTicks` (C3), contact tiers | Outlives any one session — see §2 and §3 |
| **Device capabilities** | Contacts picker, notification scheduling (reminders), share sheet, SMS handoff | Native/OS-owned. Never mirrored to the server. See §6. |

### IndexedDB object stores

```
gg (version 1)
├── sessions       keyPath: sessionId        index: byUpdatedAt, byStatus
├── contacts       keyPath: contactId        index: byTier, bySource
├── outbox         keyPath: opId (autoInc)   index: byCreatedAt          ← §5
├── sendJobs       keyPath: jobId            index: bySessionId
├── account        keyPath: key                                          ← checklistTicks, senderName
└── meta           keyPath: key                                          ← schema version, cursor mirror
```

Writes are debounced **250 ms** and committed on `visibilitychange`, `pagehide` and `freeze`.
A keystroke must never await a write; a backgrounded tab must never lose one.

---

## 2. The session schema

One session = one person the user has lost. It is a **screen-keyed document**: each screen in the
experience is a key, and everything that screen owns — its progress and the values entered on it —
lives under that key.

```js
{
  schemaVersion: 1,
  sessionId:  "ses_01J8…",        // ULID, generated on device
  userId:     "usr_01J8…",        // the only link to the account (§3)
  createdAt:  1780000000000,
  updatedAt:  1780000000000,      // max(screen.updatedAt) — the local high-water mark
  lastOpenedAt: 1780000000000,
  status:     "in_progress",      // 'in_progress' | 'sent' | 'archived'

  screens: {
    // key = the screen id used in README.md
    L3: { status: "complete", updatedAt: …, values: {
            personName: "Margaret Hayes", dateOfPassing: "2026-05-29", senderName: "Anna" } },

    D5: { status: "complete", updatedAt: …, values: {
            hearsFirstIds: ["ctc_…", "ctc_…"] } },

    C1: { status: "active",   updatedAt: …, values: {
            moments: [ { key: "announce", status: "done",  completedAt: …, recipientCount: 8 },
                       { key: "service",  status: "next"  },
                       { key: "obituary", status: "later" },
                       { key: "thanks",   status: "later" } ] } },

    C2: { status: "complete", updatedAt: …, values: {
            momentKey: "service", arrangementsMade: false, remindAt: … } },

    C3: { status: "seen",     updatedAt: … },   // status only — the ticks are account-level, not
                                                // session-level. See §2.1.

    C4: { status: "pending",  updatedAt: …, values: {
            obituaryUrl: null, obituaryPublisher: null } },

    A2: { status: "pending",  updatedAt: …, values: {
            serviceDate: null, serviceTime: null,
            servicePlace: { placeId: null, name: null, formattedAddress: null },
            serviceNotes: null } },

    A3: { status: "pending",  updatedAt: …, values: { selectedContactIds: [] } },

    A4: { status: "pending",  updatedAt: …, values: {
            includeFlowers: false, customFlorist: null,
            flowerDeliveryTarget: "service" } },

    B1: { status: "pending",  updatedAt: …, values: { personalNote: null } },
    B2: { status: "pending",  updatedAt: …, values: { serviceDetailsKnown: false } },
    B3: { status: "pending",  updatedAt: …, values: { selectedContactIds: [] } },
    B4: { status: "pending",  updatedAt: …, values: { messageOverride: null, tone: "default" } },
    B5: { status: "pending",  updatedAt: …, values: { sendJobId: null } },

    C5: { status: "pending",  updatedAt: …, values: {
            selectedContactIds: [], excludedContactIds: [] } }
  },

  cursorScreen: "A2"              // what Continue resumes to (L2's one surviving idea)
}
```

**Rules that keep this shape honest:**

1. **A value is owned by exactly one screen.** The person's name lives in `screens.L3.values` and
   nowhere else. Every other screen reads it through a selector (`selectPerson(session)`). No
   copying — the README's whole session model collapses if two screens can disagree about a name.
2. **`composedMessage` is never stored.** It is derived from L3 + A2/B1/B2 + the flowers toggle on
   every render. The one exception is a user edit (B4: typing in the always-editable message box), which pins the text into
   `screens.B4.values.messageOverride` and stops derivation (never synced in shared sync, §5).
   On the phone, a hand edit to the announcement, service or thank-you message is also saved as the
   person's planning message (`announcementMessage`, `serviceMessage`, `thanksMessage`), which syncs
   (#1077, #1081). `messageOverride` itself, and the per-person greeting, stay on the device.
3. **`screen.status`** is one of `pending` · `active` · `complete` · `seen` · `skipped`. It is what
   C1's path view and the C2 gate read; it is never inferred by checking whether fields are empty.
4. **`screen.updatedAt` is per-screen.** This is the load-bearing reason for the screen-keyed shape:
   it makes multi-device merges field-group-level rather than document-level (§5.4). A user who
   fills A2 on their phone and B1 on a tablet loses nothing.
5. **Adding a screen is additive.** Unknown keys are preserved verbatim through read/merge/write, so
   an old client never destroys a newer client's data. Bump `schemaVersion` only for renames or
   value-shape changes, and ship a forward migration keyed on it in `libs/session/migrations.ts`.
6. **Contacts are not in the session.** They are account-level and shared across sessions (see
   README's State Management); the session stores only contact *ids*.

### 2.0 In-progress message drafts: one per moment

The flow's working state is kept per moment, so starting one moment never overwrites another that
is half done ("Everything is saved on this phone as you go"):

```js
drafts: {                       // keyed by template category: announcement | service | obituary | aftercare
  announcement: { step, templateCategory, fields, selectedContactIds, messageOverride, … },
  service:      { … }
},
draftsUpdatedAt: { announcement: "2026-10-11T10:00:00.000Z", … }   // which one reopens
```

- Starting a moment resumes its own draft if it is in progress (never `sending` or `sent`; a draft
  on the picker resumes at the moment's first form), otherwise starts that moment fresh. Writing a
  draft touches only its own key.
- The app reopens the in-progress draft with the latest `draftsUpdatedAt`.
- C2 (dropped 2026-10-30 for the web editor; still the rule in the flag-off send flow): a draft at `sent` keeps only its moment and who was messaged; the typed fields, the edited
  wording and the place are dropped, per moment.
- A draft with no moment chosen yet is not kept (there is nothing in it to lose).
- Migration at load: the older single `draft` moves to `drafts[draft.templateCategory]` (dropped
  when no moment was chosen) and the `draft` key is removed. If an old `draft` sits next to
  existing `drafts` (a rollback, then an upgrade), `drafts` wins and the old `draft` is ignored.

### 2.0a Shared-person fields on the local session (`gg.sessions.v1`)

The local session list (`gg.sessions.v1`, written by `useSessions`) gains three fields. They are
additive: an older list loads, and the file keeps its key and shape.

```js
{ id: "s-…",                  // local key; never changes, never sent
  flowId: "3f2b…-4…",         // UUID v4 made on the device; the person's id on the server
  ownerId: null,              // account that owns the person; null = made here, not tied to an account
  role: "owner",              // 'owner' | 'member' (default 'owner')
  … }                         // everything else as before
```

- `flowId` comes from `crypto.randomUUID`, else a v4 built from `crypto.getRandomValues`, else from
  `Math.random` (Hermes may lack both). A session saved before this change gets one at load; it is
  saved straight away and is the same on every later load.
- Applying what the server returns (`applyRemoteFlows`) can change only the whitelisted fact fields
  (`personName`, `dateOfPassing`, `serviceDate`, `obituaryUrl`, `obituaryPublisher`, `serviceReady`)
  plus `ownerId` and `role`. From DS-7 (ADR 0001, #516) it may also change the detail fields listed
  in 2.0b, through `mergeSyncedFields` in `libs/shared/src/flowDetails.ts`, with the same
  pending-key protection. A field with an unsent local edit keeps the local value. A flow not on
  the device becomes a `role: 'member'` session. A `member` session whose flow is no longer
  returned is removed (access was lost). An `owner` session is removed only when the server names
  its flowId in `removed` (#1084, see 7); absence never removes it, so a person never pushed stays.
  The session goes with its drafts (and their `selectedContactIds`; the contacts are device-wide and
  stay). A session another account holds (`heldFor`, or another `ownerId`) is not removed. Drafts,
  `draftsUpdatedAt`, contacts, `recipientsNotified`, `momentCompletedAt`, reminders, `senderName`
  and `messageOverride` are never read from or written by it.
- The role comes from ownership: `record.ownerId` equal to the signed-in user is `owner`, anything
  else is `member`. A session with `ownerId: null` is never turned into a member.
- When the list reply had records that failed validation (`dropped > 0`), valid records are still
  merged and added, but nothing is removed, because a dropped record may be the one that is missing.
- A person added from the server sorts after the ones already on the device, and its
  `lastOpenedAt` is the record's `updatedAt` (the epoch if that will not parse), so it does not
  take over as the person the app reopens.
- The `flowId` given to an old session is stable only once the save succeeds. If storage is full
  or unavailable, the next load makes a new one.
- `flowId` is in the web URL (`/people/:flowId`, REQUIREMENTS.md §6 "Web routes"), so it ends up in
  history, bookmarks and shared links. It is **not a secret**: knowing it gives no access ("Shared
  people" below says what it allows). The local `id` is never in a URL.

### 2.0b Section fields on the local session

From DS-7 these fields sync (ADR 0001). On the wire they are flat keys: `sectionStatus` becomes
`personStatus`, `announcementStatus`, `serviceStatus`, `obituaryStatus`, `thanksStatus` (null = Not
started). Rules: for the four message keys (`serviceMessage`, `announcementMessage`,
`obituaryText`, `thanksMessage`) wire null = local `undefined` (the message follows the details)
and `''` stays `''`; for every other text key a blank value is sent as null and comes back as `''`.
Caps are in `FLOW_DETAIL_MAX_LENGTH`; text above a cap is cut on save.

The obituary list keys `obituarySurvivorList` (cap 3000) and `obituaryPrecededList` (cap 2000)
hold one list as JSON text: an array of at most 40 rows, each exactly
`{"name": string, "city": string, "relation": string}`, or `''` for no rows. Survivor relations:
spouse, child, grandchild, great-grandchild, 2nd great-grandchild, sibling, parent. Preceded
relations: spouse, child, sibling, parent. They are never cut on save: a list over its cap, or one
that does not parse, is sent as null. `obituaryPronoun` is `he`, `she`, `they` or null. The 26 new keys refuse text with a lone
surrogate (the old keys do not); every key strips them on save.

The editor saves to the same list (`gg.sessions.v1`). The fields are additive and optional: an
older list loads with its values unchanged.

```js
{ …,                          // everything in 2.0a
  // SectionFields
  birthDate, serviceType, serviceTime, servicePlace, serviceAddress, serviceNotes,
  serviceMessage, announcementMessage, obituaryText, obituaryCity, obituaryCareer,
  obituarySurvivors, obituaryNote, thanksMessage,
  // Obituary fields (#772, all optional text, all sync)
  obituaryGivenName, obituaryMiddleName, obituarySurname, obituaryAge, obituaryState, obituaryDeathPlace,
  obituaryFuneralHome, obituaryChurch, obituaryCemeteryLocation, obituaryBirthPlace, obituaryMotherName, obituaryFatherName, obituaryHighSchool,
  obituaryGradYear, obituaryDegree, obituaryCollege, obituaryJobTitle, obituaryCompany, obituaryJobYears, obituaryHobbies,
  obituaryAwards, obituaryOrganizations, obituaryPronoun, obituarySurvivorList, obituaryPrecededList, obituaryMemorial,
  sectionStatus: { service: "in_progress" },   // 'in_progress' | 'ready'; a missing key = Not started
  // ServiceEventFields
  visitationDate, visitationTime, visitationPlace, serviceOfficiant,
  burialDate, burialTime, burialPlace, burialPrivate,
  receptionDate, receptionTime, receptionPlace }
```

- A field is written in place from any page (the Obituary writes `burialPlace`, `burialPrivate` and `serviceOfficiant`); the owning section's status moves (`service` to `in_progress`), not the page's.
- `serviceDate` stays the main service's date. Contact retention reads only `serviceDate`; no
  visitation, burial or reception date affects it.
- Status is stored, not guessed. `updateSection(id, key, patch)` applies the patch and sets
  `in_progress` only when the key has no status (a `ready` section stays `ready`).
  `setSectionStatus(id, key, status | null)` sets it, or removes it for `null` (Not started). For
  `service`, `ready` also sets `serviceReady: true`; any other value sets it to `false`. A stored
  status that is not `in_progress` or `ready` is dropped at load.
- One-time copy at load: a non-empty trimmed value in `drafts.service.fields` is copied into an
  empty (`undefined`) session field: `serviceTime` to `serviceTime`, `serviceLocation` to
  `servicePlace`, `serviceNotes` to `serviceNotes`. A field cleared to `''` is never re-copied. The
  draft is not changed. When anything is copied and `sectionStatus.service` is unset, it becomes
  `in_progress`.
- `personName`, `dateOfPassing`, `serviceDate`, `obituaryUrl` and `obituaryPublisher` are written in
  place, never copied. `toFlowFacts` and the sync diff are unchanged: none of these fields sync.
- Editors clear a field to `''`, never to `undefined`. An `undefined` field would let the one-time
  draft copy run again on the next load.
- At load, a session with `serviceReady: true` and no `sectionStatus.service` gets `ready`, so the
  Overview agrees with the synced flag. Stored keys that are not a section key are dropped.
- No delete method is added (C9).

### 2.0c Checklist on the local session

The ticks and "Doesn't apply" belong to the person. Same list (`gg.sessions.v1`); the field is
additive and optional.

```js
{ …,                          // everything in 2.0b
  // ChecklistFields
  checklist: { "pronouncement": "done", "custody": "not_applicable" } }  // item id -> 'done' | 'not_applicable'
```

- A missing key means the item is open. No `checklist` at all (an older list) means every item is
  open. Item ids are those in `CHECKLIST_PHASES` (`libs/shared/src/checklist.ts`).
- `setChecklistItem(id, itemId, state | null)` sets the state, or removes the key for `null`. Other
  sessions are unchanged. Clearing an item is not deletion (C9).
- At load, ids that are not in `CHECKLIST_PHASES` and states other than `done` or `not_applicable`
  are dropped. If nothing is left, the field is removed.
- Sent and synced from #1080 (accepted on the wire since #1078; #1077), in `SYNCED_KEYS`: clients send all 37 keys on a create and only the changed ones on a patch, and merge them per item (last save wins; a pending local tick keeps its value). A device saved before #1080 has a baseline without check keys, which reads as open, so its earlier ticks are queued before the first pull is merged and are not cleared by the server's nulls. A flow with no baseline at all is seeded the same way (fixed, #1080). A phone that upgrades from an old build re-pushes its local set ticks, which can overwrite newer web changes for the same item (a pending local tick keeps its value). One wire key per item: `check` plus the item id in PascalCase
  (`pronouncement` is `checkPronouncement`, `burial-or-cremation` is `checkBurialOrCremation`), value
  `'done'`, `'not_applicable'` or null (open). 37 keys, listed by `CHECKLIST_FLOW_KEYS` in
  `libs/shared/src/checklistSync.ts`. Item ids must never be renamed: the key comes from the id, so a
  rename orphans every stored tick. The object `checklist` itself never crosses the wire (it is in
  `FORBIDDEN_SYNC_KEYS`). Per item, the last save to reach the server wins. The five Gather ticks
  (`account.checklistTicks`, section 2.1) stay on the device.

### 2.1 The screen C3 checklist lives on the account

The ticks persist — silently, as decided — but they belong to the **account**, not the session.

**Settled Oct 2026 (#176, product owner): ticks are kept on this device only.** They live in the
local `account` store as `checklistTicks: string[]` (keys: `will-or-wishes`, `pre-arranged-plans`,
`ssn-and-id`, `life-insurance`, `military-papers`; never rename one). All items start unticked.
**Split (2026-10-30, #385, #406):** this rule covers the five "Gather when you can" ticks only. The phase ticks and "Doesn't apply" marks (WEB-10) are saved on the person and sync as 37 per-item keys (§2.0c, #1077); the five Gather ticks never sync. Only the phase checks and the Overview's next item (WEB-12) read them. Still no notifications, nagging, badges or counts. The phase check is not a badge or a count. The phase ticks live on the person, in the local sessions store (`gg.sessions.v1`, field `checklist`, #414).

These five ticks are per device, not per account: a second phone starts unticked. They are read and written only by the five-item list (checklist screen, Your account), are never sent to the network, and
are emptied with everything else by "Remove everything from this device". This resolves the design
handoff's screen C3 open question as "persist". The server copy below (`users.checklistTicks`) is **not
built and not planned**; if it is ever wanted it needs a fresh decision, because syncing would
make the list something the app holds about a person.

Someone returning a year later for a second loss, on the same device, sees the paperwork they
already gathered still ticked; nobody re-ticks a military discharge record they found in 2026.

The copy's promise is absolute and is a build requirement, not a preference: **never notify, never
nag, never badge, never count.** A persisted tick may only ever be read back onto screen C3 itself. If any
future surface (C1's path, a reminder, a settings summary) wants to read `checklistTicks`, the
answer is no (the five ticks only; phase ticks: see Split above).

### Session lifecycle

- **One session is resident.** `gg.activeSessionId` names it; it is the only document in the local
  `sessions` store.
- **Previous sessions are not on the device.** They live server-side and are listed by a lightweight
  index query (id, person name, date, status, counts) — enough to render a picker without pulling
  documents.
- **Opening a previous session:** flush the resident session's outbox → confirm the server has it →
  pull the chosen document → write it as resident → delete the previous document locally. The
  order matters: never delete before the flush acknowledges. If the flush fails, refuse the swap
  and say so plainly ("We couldn't back up what you were working on. Try again when you have signal.")
- **Sent history spans all sessions** (A6) and is served from the server index, cached read-only.

### A device with no contacts does not restore a session

Because contacts never leave the device (§5), a session pulled onto a fresh install would render
recipient ids that resolve to no names — a screen that says "8 people" and can't say who. So:

**A session may only become resident on a device that can resolve its recipients.** On first launch
after sign-in, the cursor-0 pull populates the *session index* (names, dates, counts) but makes no
session resident. The user starts fresh: contacts first, then a session. Past sessions remain
listed, and a list row becomes openable once the local contact store covers its recipient ids
(matched by normalized E.164 number, so a re-import restores the link rather than duplicating it).

Screen copy for a non-openable row — plain, no apology-shaped error: "This one was written on
another phone. Bring your contacts across and you'll be able to open it."

This is a deliberate trade: the server backs up *what was written* so it isn't lost, and multi-device
is a restore story, not a live one.

---

## 3. Server tables (removed Convex design)

> **Removed (#203).** Convex, its `sessions` and `counters` tables, the `/sync/pull` and `/sync/push`
> routes and the purge cron no longer exist. Nothing in this section is live. It is kept as the
> design record for the cursor protocol in §4, which `libs/data-sync` still implements with no
> backend. Shared people sync uses the AWS data function (see "Shared people").

Two tables, as specified. Both carry the sync envelope described in §4.

```ts
// convex/schema.ts
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const syncFields = {
  seq:        v.number(),           // server-assigned monotonic sequence — the sync cursor
  updatedAt:  v.number(),           // server clock, ms
  deletedAt:  v.union(v.number(), v.null()),   // soft delete; rows are never removed
  deviceId:   v.string(),           // which device last wrote (for diagnostics, not merge)
};

export default defineSchema({
  users: defineTable({
    userId:        v.string(),      // "usr_…" — the app-level id; the only link to sessions
    authProvider:  v.union(v.literal("google"), v.literal("facebook"),
                           v.literal("x"), v.literal("password")),
    providerSub:   v.string(),      // provider subject / hashed email for password accounts
    email:         v.union(v.string(), v.null()),
    emailVerified: v.boolean(),     // recorded, NEVER gates anything (README D2)
    senderName:    v.union(v.string(), v.null()),
    contactSource: v.union(v.literal("imported"), v.literal("manual")),
    checklistTicks: v.array(v.string()),   // NOT BUILT: ticks stay on the device (§2.1, #176)
    createdAt:     v.number(),
    ...syncFields,
  }).index("by_userId", ["userId"])
    .index("by_provider", ["authProvider", "providerSub"])
    .index("by_seq", ["seq"]),

  sessions: defineTable({
    sessionId:     v.string(),      // ULID from the device — the client owns id generation
    userId:        v.string(),      // the unique-ID binding; no other user data is denormalized here
    schemaVersion: v.number(),
    status:        v.union(v.literal("in_progress"), v.literal("sent"), v.literal("archived")),
    // the screen-keyed document, stored whole. v.any() is deliberate: the server does not
    // interpret screen contents, so screens can be added client-side without a server deploy.
    screens:       v.any(),
    cursorScreen:  v.union(v.string(), v.null()),
    // denormalized for the previous-sessions picker, so listing never reads `screens`
    personName:    v.union(v.string(), v.null()),
    dateOfPassing: v.union(v.string(), v.null()),
    lastOpenedAt:  v.number(),
    createdAt:     v.number(),
    ...syncFields,
  }).index("by_sessionId", ["sessionId"])
    .index("by_user", ["userId", "lastOpenedAt"])
    .index("by_user_seq", ["userId", "seq"]),   // ← the pull query's index
});
```

**Minimal user record, by design.** No name-of-the-deceased, no contacts, no message bodies on the
`users` row. Sessions are bound to the account by `userId` and nothing else — so a user can be
deleted by nulling their `users` row without orphan cleanup, and a session document is meaningless
without it.

**The server never parses `screens`.** Only `personName` / `dateOfPassing` / `status` are lifted out
for listing, written by the client on push. This is what lets the design team add screen keys
without a backend change.

---

## 4. Cursor-based synchronization (no live backend)

> **Not live (#203).** The server side of this protocol was Convex and is removed. The web app no
> longer starts any session sync. `libs/data-sync` keeps the client code, unused.

Single user, multiple devices, no collaboration. That lets us use a **high-water-mark cursor** and
skip conflict resolution machinery entirely.

### 4.1 The sequence

A single per-user counter in a `counters` scratch document, incremented inside the same Convex
mutation transaction as the row write. Every write to `users` or `sessions` gets the next `seq` for
that user. `seq` is therefore total-ordered per user, gapless, and never reused.

Do **not** use timestamps as the cursor. Two writes in the same millisecond, or a device with a
skewed clock, silently drop rows from a `>` comparison.

### 4.2 Pull

```ts
// convex/sync.ts
export const pull = query({
  args: { cursor: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, { cursor, limit = 100 }) => {
    const userId = await requireUser(ctx);
    const rows = await ctx.db.query("sessions")
      .withIndex("by_user_seq", q => q.eq("userId", userId).gt("seq", cursor))
      .order("asc").take(limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      sessions: page,                                   // includes soft-deleted rows
      cursor: page.length ? page[page.length - 1].seq : cursor,
      hasMore,
    };
  },
});
```

- Client stores the returned `cursor` in `localStorage` (`gg.syncCursor`) and passes it next time.
- **Loop until `hasMore` is false** before treating the cursor as current.
- `cursor: 0` = full resync. First launch on a new device, or after a local wipe.
- Soft-deleted rows come back in the page with `deletedAt` set; the client deletes locally on seeing
  them. This is the whole reason for soft deletes — a hard delete is invisible to a cursor pull.
- Convex's reactive queries mean `pull` can be *subscribed* rather than polled: while the app is
  open and online, a new `seq` on another device pushes the delta down live. Same query, no
  second code path.

### 4.3 Push

Every local mutation is appended to the `outbox` store before it is applied to local state:

```js
{ opId: 41, sessionId: "ses_…", type: "session.upsert",
  patch: { screens: { A2: { status: "complete", updatedAt: 1780…, values: {…} } } },
  baseUpdatedAt: 1780…, createdAt: 1780…, attempts: 0 }
```

`sync.push` takes an ordered batch, applies each op in one transaction, assigns a `seq` per row, and
returns `{ opId, seq, serverUpdatedAt }` acks. The client drops acked ops from the outbox and
advances the cursor to the highest returned `seq` (so its own writes don't come back down).

- Ops are **idempotent by `opId`** (recorded per user, last 1000) — a retry after a lost response
  cannot double-apply.
- The outbox is **coalescing**: consecutive `session.upsert` ops for the same session merge their
  patches before send, so 200 keystrokes become one op. Sending 200 ops for one form is the most
  common way this pattern gets slow.
- Ordering is preserved per session; ops for different sessions may be batched together.

### 4.4 Merge rule

**Per-screen last-writer-wins, resolved on `screen.updatedAt` (device clock, monotonically clamped).**

```
for each screenKey in union(local.screens, remote.screens):
    if only one side has it → take it
    else → take the side with the greater screen.updatedAt
document-level scalars (status, cursorScreen, lastOpenedAt) → take the greater session.updatedAt
```

That is the entire merge. It is safe here because the two writers are the same person, who is not
editing two devices simultaneously; the screen-keyed shape means the loser of a merge is one
screen's worth of values, not a document. Do not add vector clocks or CRDTs — they'd cost real
complexity to defend against a case that doesn't exist in this product.

Clamp device clocks: `updatedAt = max(now, lastKnownServerTime + 1)` using the `serverUpdatedAt`
returned on every ack. Prevents a phone with a wrong date from pinning a stale screen as newest.

### 4.5 When sync runs

| Trigger | Action |
| --- | --- |
| App boot, online | `push` outbox → `pull` loop → hydrate |
| `visibilitychange` → hidden, `pagehide`, `freeze` | flush outbox (`keepalive` fetch / Background Sync) |
| Idle 5 s after last edit | flush outbox |
| Every 60 s while foregrounded | flush + subscribe already live |
| Back online (`online` event) | flush + full pull loop |
| Before opening a previous session | flush, and **block the swap** if it fails |

Registering a **Background Sync** / `SyncManager` tag on backgrounding is what makes "before the app
is closed" actually reliable on mobile web; a `beforeunload` handler is not. Where unavailable, the
`pagehide` + `keepalive` flush is the fallback, and the outbox covers what's missed at next boot.

### 4.6 Sync is invisible

No sync spinner, no "saved ✓" toast, no cloud icon, no error dialog. The product already promises
saving; announcing it invites doubt. The **only** places sync surfaces in the UI:

- The previous-sessions picker, when the list can't be fetched: "We can't reach your other sessions
  right now. What you're working on is safe on this phone."
- The session-swap failure above.
- A calm line on the web when saved edits have not reached the server for more than 30 s (#1098;
  see §7 "A failed pull no longer holds back saves").

A failed background flush retries with backoff (5 s → 10 s → 20 s → … capped 5 min). It says nothing,
except the calm line above once edits have waited more than 30 s.

---

## 5. What is *not* synced

This section covers the original Convex session sync, which was removed (#203).
The family-sharing design below ("Shared people") overrides it where they differ:
shared person sync never carries contact ids or edited wording (except the #1081 planning message) (C2 until it was dropped 2026-10-30, C3).

- **Contacts. Settled: they never leave the device.** Names and mobile numbers of a grieving
  family's circle are the most sensitive data in the app, and they are already on the phone
  (imported or typed). They stay in IndexedDB. In the removed Convex sync the server saw contact
  *ids* inside `screens.*.values.selectedContactIds` and nothing more — never a name, never a
  number. In shared person sync the server sees not even the ids (C3). The cost is accepted, not worked
  around: a new device starts fresh (§2). Do not add a "just this once" path that ships a name to
  the server for a preview or a receipt.
- **Message bodies.** Planning messages (`serviceMessage` and the other section messages the web editor writes) are stored on the device (C2 dropped 2026-10-30); nothing is sent from web. In the send flow, the body is derived, not stored (§2 rule 2). `messageOverride` (edited wording) is the
  user's own message text. It is kept only in the on-device draft until sent and never syncs (C2, dropped 2026-10-30 for the web editor; still true in the flag-off send flow). Since #1081 the phone also saves a hand edit to the announcement, service or thank-you message as the person's planning message, which syncs and stays after the send.
  The removed Convex design would have synced it as `screens.B4.values.messageOverride`, but nothing
  wrote it there.
- **Send jobs / delivery receipts.** Server-owned already (README B5); they are read down by their
  own query, not through the session cursor.
- *(The C3 checklist ticks are **not** synced: they stay in the local `account` store — see §2.1.
  They are the one thing that outlives a session.)*

### Third parties: Google Places

In the web editor's Service section, the service, burial, visitation and reception place fields can ask
Google Places for suggestions (#580, #614). Visitation and reception ask with no place-type filter, so a
street address typed there (often a family home) goes to Google. Google gets only the text typed in that field (at least 3 characters, after a
300 ms pause), the place types asked for, the browser key, and an autocomplete session token, plus what
any browser request sends (IP address, user agent, referrer). It gets nothing else from the person, no
contacts and no messages. Nothing loads from Google until the user types in one of these fields, and the
build needs `VITE_GOOGLE_MAPS_API_KEY`; without it the fields are plain text and Google is never
contacted. The picked text (and the address it fills) is saved like any typed text and syncs with the
other person details (`servicePlace`, `serviceAddress`, `burialPlace`, `visitationPlace`, `receptionPlace`). Google's own terms and privacy
policy apply to those requests.

On the phone, the typed text, the place types and the session token go to our gateway
(`POST /places/suggest` and `/places/details`), which sends them to Google with a server key. Google
then sees the Worker's IP address, not the phone's. The gateway stores nothing, caches nothing and
logs no request content.

### Shared people

**Decided design (family-sharing G1, 2026-10-11). Sync is built and on behind a flag.** Web runs it
when `VITE_FEATURE_SYNC`, `VITE_FEATURE_CMS` and `VITE_FEATURE_AUTH` are all `"true"`, the browser is
online and someone is signed in (`syncOn`, `apps/web/src/app/app.tsx:391`). Production has
`FEATURE_SYNC=true`. Mobile runs it when `EXPO_PUBLIC_FEATURE_SYNC` and `EXPO_PUBLIC_FEATURE_AUTH` are
`"true"`, a Clerk publishable key is set, and someone is signed in
(`apps/mobile/src/lib/useMobileFlowSync.ts`). Every `apps/mobile/eas.json` profile sets both flags.
The sharing UI (People helping, invites, join, remove) is web only, behind a separate flag,
`FEATURE_SHARING` (`VITE_FEATURE_SHARING`), which is not set in production. Mobile has no sharing UI
yet. Built by #116 (memberships and
invites), #117 (invite functions), #130 (flows), #131 (gateway routes), #132, #133, #134 (client
sync), #135, #136 (turning it on). Supersedes the read-only snapshot idea in #39.

An owner can invite family members by email. Members work on the owner's people. The shared
record is a `FLOW#` item in DynamoDB (written by the AWS data function), one per person, owned by
the owner's Clerk user id. The data function lets the owner and the owner's members read and write it;
only an owner can create one (C11). This was Supabase Postgres until #325 and #326 moved it.

**One table, `gg-data`** (`infra/aws/data.yml`). Keys are `pk` and `sk`, plus one index, `gsi1`.
Memberships, invites and flows are items in it, not tables of their own:

| `pk` | `sk` | What it is |
|---|---|---|
| `USER#<id>` | `PROFILE` | The account (see "The profile item" below) |
| `USER#<ownerId>` | `FLOW#<id>` | One person, in the owner's partition |
| `FLOW#<id>` | `FLOW` | Guard: one owner per flow id |
| `USER#<ownerId>` | `MEMBER#<memberId>` | A member of the owner's circle, in the owner's partition |
| `USER#<memberId>` | `MEMBER_OF` | The member's marker, in the member's partition |
| `USER#<ownerId>` | `INVITE#<id>` | An invite, in the owner's partition |
| `TOKEN#<sha256>` | `TOKEN` | One-use guard for an invite token. Kept after a revoke or an accept, so a hash is never used again. Removed only when the owner's account is deleted |

`gsi1` holds `REF#<userId>` on items that point at a user (a flow they last edited, an invite they
accepted). Only account deletion reads it. Key strings are built only in
`libs/data-access/src/keys.ts`; each builder checks its input, so no email or typed value can be
part of a key.

**Access rules.** The rules are one folder of TypeScript modules, `libs/data-access/src/rules/*`, run inside
the Lambda `gg-app-data`. It replaced Supabase RLS. The gateway verifies the Clerk token, then
forwards it in `x-gg-user-token` on a SigV4-signed call to the function URL (`AWS_IAM`). The data
function verifies the same token again (`loadVerifier` in `lambda.ts`), and every user action runs
as that caller. There is one user endpoint, `POST /v1 {action, args}`. Its actions are exactly
`DATA_ACTIONS` (`libs/shared/src/dataApi.ts`). Each action's args are checked before DynamoDB is
touched (C8). A second route, `POST /internal/delete-user`, is the service path for account
deletion (§7). It takes no user token: it needs the shared secret in `x-gg-service-secret`, and it
answers 404 when `DATA_SERVICE_SECRET` is empty. Its rule, `deleteUser`, is the only one that does
not run as a caller.

**A known `flowId` is not a key.** `flowId` is in web URLs (REQUIREMENTS.md §6 "Web routes"), so
treat it as known to anyone who sees a link, a history list or a screen. Every flow action checks
the caller on every call, in `libs/data-access/src/rules/flows.ts`:

- **Read:** there is no read-by-id action. `listFlows` returns only the caller's own people and, for a
  member, their owner's. Nobody else ever sees that person.
- **Change:** `updateFlow` finds the person only in the caller's partition or their owner's. A stranger,
  a removed member, an unknown id and a deleted person all get the same `not_found` (404), so the
  answer does not say whether the id exists.
- **Delete:** `deleteFlow` builds the key from the caller, so only the owner can. Anyone else gets `not_found`.
- **Create with that id:** `createFlow` fails with `conflict` (409) when the id is taken (the
  `FLOW#<id>` guard, kept until the purge). That answer does say the id exists on the server, but it
  shows nothing about the person. An id that is not on the server yet (a person kept only on the device,
  or not pushed yet) can be taken by any signed-in owner who learns it. The owner's next create then
  gets 409, the sync switches to `PATCH`, gets `not_found`, and drops that person's pending edits
  (see "Sync queue" below). Later edits go the same way, so that person stops syncing. The person stays
  on the owner's device.

The gateway refuses a `flowId` that is not a UUID (`isUuid`, `libs/gateway-flows/src/flowsRouter.ts`)
before the data function is called, and every `/flows` route needs a verified Clerk token.

**Where emails live.** The invitee's email is on the `INVITE#` item. A list of pending invites
shows only `id`, `email`, `expiresAt` and `createdAt`, never the token hash. The email the member
accepted with is copied onto `MEMBER#<memberId>`, and it is deleted with that item when the member
is removed. The `INVITE#` item, with its email, is kept for 30 days after the invite closes, then
DynamoDB deletes it (#146, "Invite emails" in §7). Account deletion removes it sooner. The profile holds
no email (the email lives in Clerk).

**What syncs** (the six facts, plus the detail fields from DS-7 once #517 to #522 ship):

- person name
- date of passing
- service date
- obituary URL
- obituary publisher
- service ready
- detail fields (`FLOW_DETAIL_KEYS` in `libs/shared/src/flowDetails.ts`, 56 keys): birth date;
  service type, time, place, address, notes; visitation date, time, place; service officiant;
  burial date, time, place and `burialPrivate`; reception date, time, place; the four messages
  (service, announcement, obituary text, thank-you); obituary city, career, survivors, note; the 26
  obituary fields from #772 (obituaryGivenName, obituaryMiddleName, obituarySurname, obituaryAge, obituaryState, obituaryDeathPlace, obituaryFuneralHome, obituaryChurch, obituaryCemeteryLocation, obituaryBirthPlace, obituaryMotherName, obituaryFatherName, obituaryHighSchool, obituaryGradYear, obituaryDegree, obituaryCollege, obituaryJobTitle, obituaryCompany, obituaryJobYears, obituaryHobbies, obituaryAwards, obituaryOrganizations, obituaryPronoun, obituarySurvivorList, obituaryPrecededList, obituaryMemorial); and
  the five section statuses. Last saved wins per field. Third-party names (survivors, parents, people who died before, with cities) reach the server
  (ADR 0001 and its 2026-11-09 addendum).

**What never syncs:**

- send-flow drafts (the four planning messages do sync, see the list above)
- `messageOverride` itself. A phone hand edit to the announcement, service or thank-you message is saved as that person's planning message (`announcementMessage`, `serviceMessage`, `thanksMessage`), which syncs and is kept after the send (#1081). The obituary link message is not saved.
- recipients, and who was told (who was messaged)
- contact ids (and contact data)
- sender name (it stays on the sender's own profile)
- the publisher's email typed on Share obituary (`gg.publisherEmail.v1.<id>`, one per person, this phone only, MOB-9)
- the five Gather ticks (`account.checklistTicks`): device only. The phase ticks and "Doesn't apply" marks (WEB-10) are sent and synced as 37 per-item keys from #1080 (accepted since #1078; §2.0c, #1077); the object `checklist` is still refused by name
- `hearsFirstIds`, `momentCompletedAt`, `remindersScheduled`
- the parser refuses these by name (`FORBIDDEN_SYNC_KEYS`), so a client that sends one gets an error

This holds for the whole `gg-data` table, not only for flows. No item holds contact data or contact
ids (C3), send-flow drafts, `messageOverride`, recipients or who was messaged, or the five Gather ticks. No `FLOW#`
item holds a `FORBIDDEN_SYNC_KEYS` key. Two names on that list are used elsewhere in the table for
other data: `senderName` on the `PROFILE` item, and `email` (the invitee's address, typed by the
owner, never a contact's) on `INVITE#` and `MEMBER#`.

Rules:

- **Membership is per owner.** A member belongs to one owner's circle, added only by that owner
  typing an email (C6). Removing a member or revoking an invite happens in profile or settings only
  (C9).
- **Merge: last write per field wins**, but a field with a pending local edit on this device is
  kept until it has been pushed, so a pull never overwrites typing that has not left the phone.
- **Deleting a person:** only the owner can. It disappears for members on their next sync, and the server
  purges it after 90 days (section 7). The owner's other devices keep it for now.
- **Removing a member:** that member's copy of the owner's people disappears on their next sync. Once they belong to no circle, their account becomes an owner again,
  so they can start their own person (#117).
- **Sync queue (`useFlowSync`).** Edits are noticed by diffing each session's six facts against
  the last facts seen for that person. The queue is kept in `storage` under
  `gg.flowQueue.v1:<userId>` (one record per account, so A, B, A keeps A's queue): the pending keys
  and values, the last facts seen per person (facts only), and the ids the server is known to have.
  Because the last-seen facts are saved, an edit made while sync was off, or while the app was
  closed, is still found on the next run. The first run after this ships has no saved last-seen
  facts, so edits made before it are not found. Edits are coalesced and sent after a short pause: a
  person this account owns and the server hasn't seen is created with `POST /flows`; anything else
  is edited with `PATCH /flows/:id` carrying only the pending keys. No upserts. A `409` on create
  switches to `PATCH`. `400/422`, `403` and `404` drop that person's pending edits (`403/404` also
  pull).
- **An id someone else took first (#942).** A person's flowId is in their page URL before it reaches
  the server, so another account can create a flow with it first. `createFlow` tells the two `409`s
  apart by who holds the `FLOW#<id>` guard: the caller (their own person, live or deleted) gets
  `conflict`; another account gets `taken`. The gateway sends both as `409` with the same copy;
  `taken` adds `code: "taken"` to the body, and the api-client maps it to the reason `taken`. Nothing
  about the other account is returned. On `taken` the client marks the id known and saves it in
  `conflicted` (with the queue). If the `PATCH` that follows gets `404` and the person is the
  caller's own (`role: 'owner'`), the client makes a new UUID, moves the queue entry and last-seen
  facts to it, creates it with all current facts and details, and calls `moveFlowId`: the session
  takes the new id and keeps the old one in `formerFlowIds` (device-only, never sent). The web app
  opens `/people/<old id>` as that person and replaces the URL with the new id. A `conflict` then
  `404` keeps the plain drop-and-pull above, so an owner's deleted person never comes back. An id
  that a re-mint made is never re-minted again (`reminted`, saved): a second `taken` then `404`
  drops and pulls. The old-to-new map (`moved`) is saved too, so after a restart that lost the
  sessions save, the person is moved before the first pull and stays one person. People who got
  stuck before this shipped (known id, no `taken` record) are not recovered. Offline, `5xx` and timeouts stop the queue and retry after 5 s doubling to 5 min, or on
  wake. A missing access token also backs off and retries. Any other failure (for example `413`)
  keeps that person's edits, and the queue carries on with the next person; they are tried again
  on the next edit, wake or pull. After a send, only keys unchanged since sending are cleared.
  `GET /flows` runs on start, on wake and every 10 minutes, one request at a time with sends, and
  goes to `applyRemoteFlows` with the pending keys so a pull never overwrites an unsent edit. A
  pull with unreadable records (`dropped > 0`) removes nothing. Nothing is shown to the user (C5, dropped 2026-10-30; the sync still stays quiet).
  A failed pull no longer holds back saves (#1098; for a week a data function that answered every pull
  with `400` left every web edit waiting on the device). The cycle still counts as failed, so the pull is
  asked again after the backoff, but the queue is sent in the same cycle, unless the pull failed
  with `offline` or `signed_out` (the send cannot work either) or `rate_limited` (the cycle keeps
  backing off). A person the server already has is still not created twice: a person queued for
  creation may now be sent before any pull has worked, but a create for an id the server holds gets
  `409`, then `known` is set and the same edit goes as a PATCH. If that PATCH gets `404` (the person
  was deleted), the queue entry is dropped and no second create is sent.
  When edits have waited more than 30 s and sends keep failing (offline included; a failed pull alone
  does not count), the web shows one calm status line ("saved in this browser ... will reach your
  account when we can connect again", a polite live region, hidden while the browser itself cannot
  save). It clears after a send works or the queue is empty. A per-person soft failure also clears it
  while that person's edits stay queued (accepted).
  `GET /flows?include=removed` (#1088) answers `{ flows, removed }`. `removed` holds the ids of the
  caller's OWN people that are soft-deleted and whose 90-day `ttl` has not passed. It is read from the
  same owner query as `flows` (no extra read). A member and a stranger always get `removed: []`; another
  account's ids are never listed. Without the parameter, or with any other value, the body is the bare
  array as before, so installed builds keep working. The gateway sends the data function
  `listFlows` with `{ includeRemoved: true }`; an older data function refuses that arg, so redeploy the
  data function before a client asks for it.
- **Per-key edit times (#1096).** `PATCH /flows/:id` and `POST /flows` accept an optional `editedAt`:
  `{ [syncedKey]: ISO-8601 UTC time }`. The gateway refuses (400) an `editedAt` that is not a plain
  object, is empty, has a key that is not a synced key or is not also in the same request's fields, or
  has a time that is not a real ISO-8601 UTC time (`parseEditedAt`, `libs/shared/src/flowDetails.ts`).
  The data function keeps a map of these times on the flow item (`editedAt`, per key). For each key in
  a patch: when the request has a time for that key AND a time is stored for it AND the incoming one is
  older, the key is skipped and the stored value stays. Otherwise the value is written and its time is
  stored (an equal time writes). If every key is skipped, nothing is written (`updatedAt` and
  `updatedBy` do not change). The answer is always the full current record, so a skipped key comes back
  with the newer value. `editedAt` is not in `FlowRecord`: the app only needs the merged values, and
  the times stay on the server. Three rules (owner, 2026-12-01):
  1. **A write without a time gets the server's time.** A key sent with no time for it (an old build,
     or a request with no `editedAt`) is never skipped (except under rule 3, the pair), and the server stores its own `now` as that
     key's time. For an old client, arrival time is the edit time, as it was before. A later edit that
     carries an older time cannot overwrite it. `createFlow` does the same for every key it is given.
  2. **A future time is cut back.** Every incoming time is cut to `min(time, now + 5 minutes)` before it
     is compared or stored, so a device with a fast clock cannot lock a field. A time of 2099 is
     stored as now plus 5 minutes.
  3. **`serviceStatus` and `serviceReady` move together** (`withServicePair`). If either is skipped,
     both are skipped, even if the other one was sent without a time. When both are written they get the same
     stored time, the later of the two. A pair key sent alone is compared with the later of the pair's two
     stored times and skipped if its own (cut or stamped) time is older; if written, it stores its own time.
  Because every write carries times, every write rewrites the whole `editedAt` map and takes a numeric
  `rev` lock: the write needs `rev` to be what was read (or still absent), and it adds 1. A writer that
  got in between the read and the write makes the condition fail, and the action reads again (up to 3
  tries, then `busy`). The lock is one fixed-size condition however many keys are written, which keeps
  the update under DynamoDB's 4 KB expression limit (a unit test checks the all-keys case). After 3
  collisions in a row a write answers 503; concurrent edits to one person are rare.
  - **Mixed fleet example.** An old phone (no `editedAt`) and the new web app edit `personName` of the
    same person. The web edits at 10:00 by its clock, but its request arrives late. The phone edits at
    10:05 and its write arrives first: the server stamps 10:05 (its own now). The late web request
    carries 10:00, which is older than 10:05, so it is skipped and the phone's name stays. If the
    order is the other way round, the web write lands first with 10:00, then the phone's write is
    stamped with the server's later now and wins. Either way the later edit wins.
  - **Device clocks decide the order between devices** (accepted by the owner, 2026-12-01). A device
    with a wrong clock can win or lose within the 5-minute allowance; a clock further ahead is cut back
    to the server's now plus 5 minutes.
  - **Deploy order.** The contract is 2 (`DATA_CONTRACT_VERSION`). Redeploy the data function first (the
    owner does it; until then the deploy smoke is red, #1097). An old data function refuses an
    `editedAt` arg (400), so no client may send it before that. The client change is a separate ticket
    that merges only after the data function is live. Old clients send no `editedAt` and keep working.
  - **Client half (#1100).** `useFlowSync` keeps the time (ms) of the last local edit per queued key, saved in
    the queue record under `editTimes` (same storage; a re-edit takes the new time). `createFlow` and `patchFlow`
    take those times as a last argument and build `editedAt` from the keys of the final body only, as ISO UTC;
    with no times, or none for a sent key, `editedAt` is left out. A time leaves storage with its key once sent. A
    queue saved by an older build has no `editTimes` and sends no `editedAt`. A 400 on a timed write is retried once without times (like an older build), because a rolled-back data function or a bad stored time must not lose the user's edit; only a 400 on the untimed retry drops the edit. Times are kept only for 0 <= ms <= 253402300799999 (a 4-digit year).
    When the saved record holds another value than the one sent for a timed key (a newer edit won elsewhere), the
    cycle pulls at once and the pull's merge puts the server's value on the device.
    Known limit: the edit time is when the device noticed the change (the scan), so edits made while signed out
    get the sign-in time.
- **Invites** (`rules/invites.ts`) last 7 days. An owner can create at most 10 in any 24 hours and
  have at most 20 open at once. Only an owner with a verified email can invite.
- **Joining** (`rules/acceptInvite.ts`). An invite works once, only for the invited email with
  `emailVerified`, and only while the inviter is an owner with no `MEMBER_OF`. A joiner who owns
  people (deleted ones too), has members or is already a member gets `invite_conflict`, but only
  after the token checks pass; a bad token gets `unusable`. The joiner's own open, unexpired
  invites are revoked in the same transaction.
- Account actions (invite, join, remove) need a connection; the sync itself stays invisible and
  never blocks the app or a flow (§4.6 "Sync is invisible").

### The profile item (DynamoDB, live)

One `PROFILE` item per account (`pk` = `USER#<id>`, `sk` = `PROFILE`), written by the AWS data function (`libs/data-access`).

| Attribute | Notes |
|---|---|
| `userId`, `accountType`, `version`, `createdAt`, `updatedAt` | Set by the server only |
| `senderName` | The name messages are signed with. Set from `firstName` on a save that sends a non-empty `firstName`; a blank or null `firstName` never clears it. Members see it (it is the only profile field they see). Mobile and the send flow read this one. |
| `contactSource` | `import` or `manual` |
| `firstName`, `lastName` | Optional, up to 100 characters each, one line. Owner only. |
| `birthDate` | Optional, `yyyy-mm-dd`, 1900 or later, not in the future. Owner only. |
| `address` | Optional map `{ line1, line2, city, state, zip }`. US shape: state is any 2 capital letters (checked for shape only, not against a list of real states), ZIP is 5 or 5+4 digits, `line2` may be empty. Owner only. |
| `fullName` (legacy) | Items saved before #593 hold one string. It is split on read (last word = last name) and removed once both `firstName` and `lastName` are written (a save of only one fills the other from the split first). Older clients may still send `fullName`; it is split on write and leaves `senderName` alone. |

`firstName`, `lastName`, `birthDate` and `address` are never in a member view, a log line, an email or a flow.

## 6. Auth seam

The local Convex setup and its dev auth stub (`GG_DEV_AUTH`, `x-gg-user`) were removed (#203).
Accounts use Clerk; the gateway verifies the Clerk token (see REQUIREMENTS.md §6 "Identity").

---

## 7. Retention and deletion

**Settled: soft-delete, then hard-purge at 90 days.**

- Deleting a session sets `deletedAt`, keeping the tombstone so the cursor pull can propagate the
  delete to the user's other devices (§4.2).
- The 90-day hard purge was a Convex cron. It was removed with Convex (#203).
- **A server copy exists.** A signed-in person with sync on has their people's details in
  `gg-data` ("Shared people" in §5).
- **"Remove everything from this device"** (Settings, `apps/web/src/screens/Settings.tsx`) clears
  every local store on this device only, including the outbox (`apps/web/src/lib/removeFromDevice.ts`).
  It sends no request to the gateway or the data function; it only ends the Clerk session on this
  device. No 90-day window, no tombstones, no confirmation-email round-trip. Someone asking for this
  is asking for it now. It is only in the build with the editor off. With the editor on (production),
  Settings does not offer it, and Account offers "Delete account", which deletes the account and
  then clears this device (`deleteAccountThenClear`).
- **Deleting one person on the server (`deleteFlow`, #216).** Only the owner can delete a person. A
  member, a stranger, an unknown id, an already-deleted person and an expired one all get `not_found`,
  and nothing changes. The action sets `deletedAt` and `ttl` (now + 90 days, epoch seconds) on the flow,
  and the same `ttl` on the `FLOW#<id>` guard, in one transaction. A deleted person is hidden from the person reads
  (`listFlows`, `updateFlow`), and its id stays taken (`createFlow` gets `conflict` for the owner and
  `taken` for anyone else, #942) until DynamoDB
  purges both items after 90 days. A joiner who owns only a deleted person is still refused (C11).
  The owner's other devices drop the person at their next pull, because the server names the id in
  `removed` (#1084). The client never guesses a delete from absence: an empty or partial list removes
  nobody. The device clears the person's sync state, discards an unsent edit for them and never
  creates the id again. A failed or offline pull removes nothing. `removed` names a deleted person
  only for 90 days (the soft-delete `ttl`): a device offline longer than that keeps the person, and an
  edit there could create them again. Account deletion (below) still removes everything.
- **Invite emails (#146, settled 2026-10-21).** An invite carries the email of a third party who
  never agreed to anything, so the `INVITE#` item is deleted after 30 days: 30 days after it expires
  or is revoked, whichever is first, and 30 days after it is accepted. The access rules set the
  `ttl` attribute (epoch seconds) on the item: at create time to expiry + 30 days, in the revoke
  write to revoke time + 30 days (or the expiry-based ttl, when the invite had already expired),
  and in the accept transaction to acceptance time + 30 days. The same goes for the joiner's own
  open invites that the accept revokes. An open invite keeps only its expiry-based ttl. DynamoDB
  deletes an expired item some time after the ttl passes, not at the exact second, so the rule is
  "about 30 days", and every read ignores an invite whose ttl has passed but which is not yet deleted
  (`getLive` and `queryLive`, `libs/data-access/src/read.ts`). The `TOKEN#` guard holds no email and
  has no ttl; it stays so a used hash is never used again. When an invite closes (revoke or accept),
  the same write strips `ownerId` and `inviteId` from its guard, so the guard names nobody. A guard for
  an invite that only expires keeps them, plus a `gsi1` ref to the owner, so account deletion
  (`deleteUser`) still finds and removes it after the `INVITE#` item has gone. No membership or
  profile item has a ttl. There is no backfill: invites written before the data function is
  redeployed with #146 have no ttl and are kept. Sharing is off in production, so none are expected.
  Nothing else reads a closed invite: the members list shows open invites, the rate limit looks back
  24 hours, and "one open invite per email" covers open invites.
- Deletion is never offered inside a flow — only in settings, never on C1, and never as a swipe
  action on a session row. A mis-swipe here is unforgivable in a way it isn't in a mail app.

### Account deletion (#327)

A Clerk `user.deleted` webhook (`POST /webhooks/clerk` on the gateway, Svix signature and 5 minute timestamp
checked, secret `CLERK_WEBHOOK_SECRET`) calls the data function's **service path**, `POST /internal/delete-user`.
That path is not a user action (not in `DATA_ACTIONS`) and takes no user token, because the user is gone. It
needs two locks: the Function URL's SigV4 check (only the gateway's IAM user) and the shared secret header
`x-gg-service-secret` (`DATA_SERVICE_SECRET`, compared in constant time; unset means the path answers 404).
User-token checks on `/v1` are unchanged. `deleteUser` (libs/data-access/src/rules/deleteUser.ts) deletes the
user's whole partition (profile, flows, members, invites, MEMBER_OF), the FLOW# guards and TOKEN# items of
what they owned, their MEMBER# row under an owner, and invites they accepted. It frees their members
(back to owner) and sets `updatedBy` to null on flows they last edited. Idempotent; their partition goes last
so a retry after a crash finds the same work. A failure answers 502 and Clerk retries. If the data function answers 404 (no
`DATA_SERVICE_SECRET` set, so the path is off) the webhook answers 503 "not configured"; Clerk retries that too,
so once Peter sets the secret a later retry succeeds, and an event that exhausts its retries is lost until
re-sent from the Clerk dashboard. A `user.deleted` payload may have no `id` (Clerk's DeletedObject does not
require it); the webhook answers 204 for that, since a retry cannot help. Bodies over 64 KB answer 413.
Known gap: gsi1 is eventually consistent, so a flow edited by the user less than about 1 second before the delete
can keep `updatedBy` pointing at the gone id. Low risk: the id is never shown and the flow stays readable.

## 8. Still open

1. **Account deletion wording** — nulling the `users` row leaves sessions unreadable but present
   until purge. Confirm this satisfies the promise the privacy copy will make.
2. **Auth provider mechanism** — deferred by decision (§6); blocks D1's social buttons.
3. **Outbox durability across reinstall** — IndexedDB dies with the app, so unflushed edits are lost.
   Given the 250 ms debounce and the idle flush, exposure is seconds of typing. Acceptable?
4. **Contact re-match on re-import** — matching by normalized E.164 (§2) fails for a contact whose
   number changed between devices. Falls back to unresolved; confirm that's tolerable.
