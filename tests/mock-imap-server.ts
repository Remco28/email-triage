import { createServer, type Server, type Socket } from "node:net";

export interface MockEmail {
  uid: number;
  gmThrid?: string;
  gmMsgid?: string;
  gmLabels?: string[];
  flags: string[];
  from: string;
  to: string[];
  subject: string;
  date: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  listUnsubscribe?: string;
  textBody: string;
  htmlBody?: string;
}

export interface MockMailbox {
  name: string;
  specialUse?: string;
  uidValidity: number;
  nextUid: number;
  messages: MockEmail[];
}

function imapQuote(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatAddrList(addrs: string[]): string {
  if (addrs.length === 0) return "NIL";
  const parts = addrs.map((addr) => {
    const [mailbox = "user", host = "example.com"] = addr.split("@");
    return `(NIL NIL ${imapQuote(mailbox)} ${imapQuote(host)})`;
  });
  return `(${parts.join(" ")})`;
}

function buildHeaders(m: MockEmail, requestedFields?: string[]): string {
  const all: Array<[string, string]> = [
    ["From", m.from],
    ["To", m.to.join(", ")],
    ["Subject", m.subject],
    ["Date", m.date],
    ["Message-ID", m.messageId],
  ];
  if (m.inReplyTo) all.push(["In-Reply-To", m.inReplyTo]);
  if (m.references && m.references.length > 0) {
    all.push(["References", m.references.join(" ")]);
  }
  if (m.listUnsubscribe) all.push(["List-Unsubscribe", m.listUnsubscribe]);

  const wanted = requestedFields
    ? new Set(requestedFields.map((f) => f.toLowerCase()))
    : null;
  const lines = all
    .filter(([k]) => !wanted || wanted.has(k.toLowerCase()))
    .map(([k, v]) => `${k}: ${v}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

function buildRawRfc822(m: MockEmail): string {
  const hdrs = buildHeaders(m).trimEnd();
  if (m.htmlBody) {
    const boundary = "----mock-boundary-789";
    return [
      hdrs,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      m.textBody,
      `--${boundary}`,
      `Content-Type: text/html; charset=utf-8`,
      ``,
      m.htmlBody,
      `--${boundary}--`,
      ``,
    ].join("\r\n");
  }
  return `${hdrs}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${m.textBody}\r\n`;
}

function parseUidSet(setStr: string, allUids: number[]): number[] {
  const matched = new Set<number>();
  for (const part of setStr.split(",")) {
    if (part.includes(":")) {
      const [startStr, endStr] = part.split(":");
      const start = Number(startStr);
      const end = endStr === "*" ? Number.MAX_SAFE_INTEGER : Number(endStr);
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      for (const u of allUids) {
        if (u >= lo && u <= hi) matched.add(u);
      }
    } else {
      const n = Number(part);
      if (allUids.includes(n)) matched.add(n);
    }
  }
  return allUids.filter((u) => matched.has(u));
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return t;
}

/**
 * Lightweight real-TCP IMAP4rev1 server (supporting Gmail X-GM-EXT-1, MOVE, UIDPLUS, SPECIAL-USE)
 * for deterministic, zero-network integration testing of ImapFlow and our ImapEngine.
 */
export class MockImapServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  public readonly mailboxes = new Map<string, MockMailbox>();
  public totalConnectionsOpened = 0;
  public currentConnections = 0;
  public maxConcurrentConnections = 0;
  public port = 0;

  constructor(
    public readonly validUser = "tester@gmail.com",
    public readonly validPass = "abcd-efgh-ijkl-mnop"
  ) {
    this.mailboxes.set("INBOX", {
      name: "INBOX",
      uidValidity: 1001,
      nextUid: 1,
      messages: [],
    });
    this.mailboxes.set("[Gmail]/Sent Mail", {
      name: "[Gmail]/Sent Mail",
      specialUse: "\\Sent",
      uidValidity: 1002,
      nextUid: 1,
      messages: [],
    });
    this.mailboxes.set("[Gmail]/Trash", {
      name: "[Gmail]/Trash",
      specialUse: "\\Trash",
      uidValidity: 1003,
      nextUid: 1,
      messages: [],
    });
    this.mailboxes.set("[Gmail]/All Mail", {
      name: "[Gmail]/All Mail",
      specialUse: "\\All",
      uidValidity: 1004,
      nextUid: 1,
      messages: [],
    });
  }

  addEmail(
    folder: string,
    email: Omit<MockEmail, "uid"> & { uid?: number }
  ): MockEmail {
    let box = this.mailboxes.get(folder);
    if (!box) {
      box = {
        name: folder,
        uidValidity: 2000 + this.mailboxes.size,
        nextUid: 1,
        messages: [],
      };
      this.mailboxes.set(folder, box);
    }
    const uid = email.uid ?? box.nextUid++;
    if (uid >= box.nextUid) box.nextUid = uid + 1;
    const rec: MockEmail = {
      ...email,
      uid,
    };
    box.messages.push(rec);
    return rec;
  }

  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = createServer((socket) => this.handleConnection(socket));
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
          this.server = srv;
          resolve(addr.port);
        } else {
          reject(new Error("Failed to bind mock IMAP port"));
        }
      });
    });
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) {
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    this.totalConnectionsOpened++;
    this.currentConnections++;
    if (this.currentConnections > this.maxConcurrentConnections) {
      this.maxConcurrentConnections = this.currentConnections;
    }

    let selectedFolder: string | null = null;
    let buffer = "";

    const send = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    send(
      "* OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE SPECIAL-USE X-GM-EXT-1 LITERAL+] Mock Gmail IMAP ready"
    );

    socket.on("close", () => {
      this.sockets.delete(socket);
      this.currentConnections = Math.max(0, this.currentConnections - 1);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\r\n")) {
        const idx = buffer.indexOf("\r\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!line.trim()) continue;
        this.processLine(line, send, () => selectedFolder, (f) => {
          selectedFolder = f;
        }, socket);
      }
    });
  }

  private processLine(
    line: string,
    send: (s: string) => void,
    getSelected: () => string | null,
    setSelected: (f: string | null) => void,
    socket: Socket
  ): void {
    const firstSpace = line.indexOf(" ");
    if (firstSpace <= 0) return;
    const tag = line.slice(0, firstSpace);
    const rest = line.slice(firstSpace + 1).trim();
    const upper = rest.toUpperCase();

    if (upper === "CAPABILITY") {
      send("* CAPABILITY IMAP4rev1 UIDPLUS MOVE SPECIAL-USE X-GM-EXT-1");
      send(`${tag} OK CAPABILITY completed`);
      return;
    }

    if (upper.startsWith("ID ")) {
      send('* ID ("name" "MockGmailIMAP")');
      send(`${tag} OK ID completed`);
      return;
    }

    if (upper === "NOOP") {
      send(`${tag} OK NOOP completed`);
      return;
    }

    if (upper === "LOGOUT") {
      send("* BYE Mock IMAP logging out");
      send(`${tag} OK LOGOUT completed`);
      socket.end();
      return;
    }

    if (upper.startsWith("LOGIN ")) {
      const m = rest.match(/^LOGIN\s+("([^"]*)"|\S+)\s+("([^"]*)"|\S+)/i);
      const user = m ? unquote(m[1]!) : "";
      const pass = m ? unquote(m[3]!) : "";
      if (user === this.validUser && pass === this.validPass) {
        send(
          `${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE SPECIAL-USE X-GM-EXT-1] LOGIN completed`
        );
      } else {
        send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
      }
      return;
    }

    if (upper.startsWith("LIST ")) {
      const m = rest.match(/^LIST\s+("([^"]*)"|\S+)\s+("([^"]*)"|\S+)/i);
      const mailboxPattern = m ? unquote(m[3]!) : "*";
      if (mailboxPattern === "") {
        // RFC 3501 hierarchy delimiter probe: return empty root name only
        send('* LIST (\\Noselect) "/" ""');
        send(`${tag} OK LIST completed`);
        return;
      }
      for (const box of this.mailboxes.values()) {
        const attrs = box.specialUse
          ? `\\HasNoChildren ${box.specialUse}`
          : "\\HasNoChildren";
        send(`* LIST (${attrs}) "/" ${imapQuote(box.name)}`);
      }
      send(`${tag} OK LIST completed`);
      return;
    }

    if (upper.startsWith("CREATE ")) {
      const folder = unquote(rest.slice(7));
      if (!this.mailboxes.has(folder)) {
        this.mailboxes.set(folder, {
          name: folder,
          uidValidity: 2000 + this.mailboxes.size,
          nextUid: 1,
          messages: [],
        });
      }
      send(`${tag} OK CREATE completed`);
      return;
    }

    if (upper.startsWith("STATUS ")) {
      const m = rest.match(/^STATUS\s+("([^"]*)"|\S+)\s+\(([^)]+)\)/i);
      if (!m) {
        send(`${tag} BAD Invalid STATUS`);
        return;
      }
      const folder = unquote(m[1]!);
      const box = this.mailboxes.get(folder);
      if (!box) {
        send(`${tag} NO Mailbox does not exist`);
        return;
      }
      const unseen = box.messages.filter(
        (msg) => !msg.flags.includes("\\Seen")
      ).length;
      send(
        `* STATUS ${imapQuote(folder)} (MESSAGES ${box.messages.length} UNSEEN ${unseen} UIDNEXT ${box.nextUid} UIDVALIDITY ${box.uidValidity})`
      );
      send(`${tag} OK STATUS completed`);
      return;
    }

    if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
      const isSelect = upper.startsWith("SELECT ");
      const folder = unquote(rest.slice(isSelect ? 7 : 8));
      const box = this.mailboxes.get(folder);
      if (!box) {
        send(`${tag} NO Mailbox does not exist`);
        return;
      }
      setSelected(folder);
      send(`* ${box.messages.length} EXISTS`);
      send(`* 0 RECENT`);
      send(`* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid`);
      send(`* OK [UIDNEXT ${box.nextUid}] Predicted next UID`);
      send(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)`);
      send(
        `* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)]`
      );
      send(`${tag} OK [READ-WRITE] SELECT completed`);
      return;
    }

    if (upper.startsWith("UID SEARCH ")) {
      const folder = getSelected();
      const box = folder ? this.mailboxes.get(folder) : null;
      if (!box) {
        send(`${tag} NO No mailbox selected`);
        return;
      }
      const query = rest.slice("UID SEARCH ".length);
      let results = [...box.messages];

      const fromMatch = query.match(/FROM\s+("([^"]*)"|\S+)/i);
      if (fromMatch) {
        const needle = unquote(fromMatch[1]!).toLowerCase();
        results = results.filter((m) => m.from.toLowerCase().includes(needle));
      }

      const subjMatch = query.match(/SUBJECT\s+("([^"]*)"|\S+)/i);
      if (subjMatch) {
        const needle = unquote(subjMatch[1]!).toLowerCase();
        results = results.filter((m) =>
          m.subject.toLowerCase().includes(needle)
        );
      }

      const hdrMsgIdMatch = query.match(
        /HEADER\s+MESSAGE-ID\s+("([^"]*)"|\S+)/i
      );
      if (hdrMsgIdMatch) {
        const needle = unquote(hdrMsgIdMatch[1]!).toLowerCase();
        results = results.filter(
          (m) => m.messageId.toLowerCase() === needle
        );
      }

      const uids = results.map((m) => m.uid).sort((a, b) => a - b);
      send(`* SEARCH${uids.length > 0 ? ` ${uids.join(" ")}` : ""}`);
      send(`${tag} OK SEARCH completed`);
      return;
    }

    if (upper.startsWith("UID FETCH ")) {
      const folder = getSelected();
      const box = folder ? this.mailboxes.get(folder) : null;
      if (!box) {
        send(`${tag} NO No mailbox selected`);
        return;
      }
      const m = rest.match(/^UID FETCH\s+(\S+)\s+(.+)$/i);
      if (!m) {
        send(`${tag} BAD Invalid UID FETCH`);
        return;
      }
      const seqSet = m[1]!;
      const fetchSpec = m[2]!;
      const fetchUpper = fetchSpec.toUpperCase();
      const allUids = box.messages.map((x) => x.uid);
      const matchedUids = new Set(parseUidSet(seqSet, allUids));

      for (let i = 0; i < box.messages.length; i++) {
        const msg = box.messages[i]!;
        if (!matchedUids.has(msg.uid)) continue;
        const seqNum = i + 1;
        const rawFull = buildRawRfc822(msg);
        const parts: string[] = [`UID ${msg.uid}`];

        if (fetchUpper.includes("FLAGS")) {
          parts.push(`FLAGS (${msg.flags.join(" ")})`);
        }
        if (fetchUpper.includes("RFC822.SIZE")) {
          parts.push(`RFC822.SIZE ${Buffer.byteLength(rawFull, "utf8")}`);
        }
        if (fetchUpper.includes("X-GM-THRID")) {
          parts.push(`X-GM-THRID ${msg.gmThrid ?? String(100000 + msg.uid)}`);
        }
        if (fetchUpper.includes("X-GM-MSGID")) {
          parts.push(`X-GM-MSGID ${msg.gmMsgid ?? String(200000 + msg.uid)}`);
        }
        if (fetchUpper.includes("X-GM-LABELS")) {
          const lbls = (msg.gmLabels ?? []).map((l) => imapQuote(l)).join(" ");
          parts.push(`X-GM-LABELS (${lbls})`);
        }
        if (fetchUpper.includes("ENVELOPE")) {
          const env = [
            imapQuote(msg.date),
            imapQuote(msg.subject),
            formatAddrList([msg.from]),
            formatAddrList([msg.from]),
            formatAddrList([msg.from]),
            formatAddrList(msg.to),
            "NIL",
            "NIL",
            msg.inReplyTo ? imapQuote(msg.inReplyTo) : "NIL",
            imapQuote(msg.messageId),
          ].join(" ");
          parts.push(`ENVELOPE (${env})`);
        }

        const hdrFieldMatch = fetchSpec.match(
          /BODY\.PEEK\[HEADER\.FIELDS\s+\(([^)]+)\)\]/i
        );
        if (hdrFieldMatch) {
          const fields = hdrFieldMatch[1]!.trim().split(/\s+/);
          const hdrStr = buildHeaders(msg, fields);
          const len = Buffer.byteLength(hdrStr, "utf8");
          parts.push(
            `BODY[HEADER.FIELDS (${hdrFieldMatch[1]!})] {${len}}\r\n${hdrStr}`
          );
        } else if (
          fetchUpper.includes("BODY.PEEK[]") ||
          fetchUpper.includes("BODY[]")
        ) {
          const len = Buffer.byteLength(rawFull, "utf8");
          parts.push(`BODY[] {${len}}\r\n${rawFull}`);
        }

        send(`* ${seqNum} FETCH (${parts.join(" ")})`);
      }

      send(`${tag} OK FETCH completed`);
      return;
    }

    if (upper.startsWith("UID COPY ") || upper.startsWith("UID MOVE ")) {
      const isMove = upper.startsWith("UID MOVE ");
      const folder = getSelected();
      const srcBox = folder ? this.mailboxes.get(folder) : null;
      if (!srcBox) {
        send(`${tag} NO No mailbox selected`);
        return;
      }
      const m = rest.match(/^UID (?:COPY|MOVE)\s+(\S+)\s+(.+)$/i);
      if (!m) {
        send(`${tag} BAD Invalid COPY/MOVE`);
        return;
      }
      const targetName = unquote(m[2]!);
      let dstBox = this.mailboxes.get(targetName);
      if (!dstBox) {
        dstBox = {
          name: targetName,
          uidValidity: 2000 + this.mailboxes.size,
          nextUid: 1,
          messages: [],
        };
        this.mailboxes.set(targetName, dstBox);
      }

      const srcUids = parseUidSet(
        m[1]!,
        srcBox.messages.map((x) => x.uid)
      );
      const dstUids: number[] = [];

      for (const uid of srcUids) {
        const idx = srcBox.messages.findIndex((x) => x.uid === uid);
        if (idx < 0) continue;
        const msg = srcBox.messages[idx]!;
        const newUid = dstBox.nextUid++;
        dstBox.messages.push({ ...msg, uid: newUid });
        dstUids.push(newUid);
      }

      if (isMove) {
        const movedSet = new Set(srcUids);
        srcBox.messages = srcBox.messages.filter((x) => !movedSet.has(x.uid));
      }

      if (srcUids.length > 0) {
        send(
          `* OK [COPYUID ${dstBox.uidValidity} ${srcUids.join(",")} ${dstUids.join(",")}] Copied`
        );
      }
      send(`${tag} OK ${isMove ? "MOVE" : "COPY"} completed`);
      return;
    }

    if (upper.startsWith("UID STORE ")) {
      const folder = getSelected();
      const box = folder ? this.mailboxes.get(folder) : null;
      if (box && upper.includes("\\DELETED")) {
        const m = rest.match(/^UID STORE\s+(\S+)\s+/i);
        if (m) {
          const uids = new Set(
            parseUidSet(
              m[1]!,
              box.messages.map((x) => x.uid)
            )
          );
          for (const msg of box.messages) {
            if (uids.has(msg.uid) && !msg.flags.includes("\\Deleted")) {
              msg.flags.push("\\Deleted");
            }
          }
        }
      }
      send(`${tag} OK STORE completed`);
      return;
    }

    if (upper === "EXPUNGE" || upper.startsWith("UID EXPUNGE ")) {
      const folder = getSelected();
      const box = folder ? this.mailboxes.get(folder) : null;
      if (box) {
        box.messages = box.messages.filter(
          (m) => !m.flags.includes("\\Deleted")
        );
      }
      send(`${tag} OK EXPUNGE completed`);
      return;
    }

    send(`${tag} OK Command acknowledged`);
  }
}
