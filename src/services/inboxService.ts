import tls from "tls";
import { ProcessedMessage, RfqCounter } from "../models/AssigneeEmail";
import { Attachment } from "../models/Attachment";
import { Enquiry } from "../models/Enquiry";
import { mirrorAttachmentToDrive } from "./gdriveService";

// ---------------------------------------------------------------------------
// Drive Upload Queue — limits concurrent uploads to avoid OOM on the server
// ---------------------------------------------------------------------------
interface DriveUploadTask {
	enquiryId: string;
	filename: string;
	contentType: string;
	data: Buffer;
	kind: string;
}

const DRIVE_QUEUE_CONCURRENCY = 2; // max simultaneous Drive uploads
let _driveActiveUploads = 0;
const _driveQueue: DriveUploadTask[] = [];

function enqueueDriveUpload(task: DriveUploadTask): void {
	_driveQueue.push(task);
	_pumpDriveQueue();
}

function _pumpDriveQueue(): void {
	while (
		_driveActiveUploads < DRIVE_QUEUE_CONCURRENCY &&
		_driveQueue.length > 0
	) {
		const task = _driveQueue.shift()!;
		_driveActiveUploads++;
		mirrorAttachmentToDrive(
			task.enquiryId,
			task.filename,
			task.contentType,
			task.data,
			task.kind,
		)
			.catch((err) =>
				console.error("[DriveQueue] Upload error:", err?.message || err),
			)
			.finally(() => {
				_driveActiveUploads--;
				_pumpDriveQueue();
			});
	}
}

export interface IngestStats {
	mailbox: string;
	includeRead: boolean;
	matched: number;
	downloaded: number;
	skippedKnown: number;
	skippedNoise: number;
	created: number;
	threaded: number;
	lastRunAt?: string;
	error?: string;
}

export interface EmailAttachment {
	filename: string;
	contentType: string;
	data: Buffer;
}

export interface ParsedEmail {
	messageId: string;
	inReplyTo: string;
	references: string;
	fromName: string;
	fromEmail: string;
	subject: string;
	body: string;
	date: string;
	attachments: EmailAttachment[];
}

const INTERNAL_DOMAINS = ["encon.co.in", "encon.in"];
const GENERIC_DOMAINS = new Set([
	"gmail.com",
	"yahoo.com",
	"yahoo.co.in",
	"hotmail.com",
	"outlook.com",
	"rediffmail.com",
	"icloud.com",
	"ymail.com",
	"gmx.com",
	"live.com",
	"zoho.com",
	"proton.me",
	"protonmail.com",
	"aol.com",
	"mail.com",
]);
const GENERIC_NAMES = new Set([
	"purchase",
	"purchasing",
	"sales",
	"info",
	"enquiry",
	"enquiries",
	"inquiry",
	"rfq",
	"accounts",
	"procurement",
	"admin",
	"office",
	"mail",
]);
const DOMAIN_DROP = new Set([
	"co",
	"com",
	"net",
	"org",
	"gov",
	"edu",
	"ac",
	"in",
	"info",
]);
const LABEL_REMINDER_SUBJECT = "Reminder: label new RFQ emails";

function envFlag(name: string): boolean | null {
	const val = process.env[name];
	if (!val || !val.trim()) return null;
	return ["1", "true", "yes"].includes(val.trim().toLowerCase());
}

function curatedMailbox(): boolean {
	const mbox = (process.env.IMAP_MAILBOX || "INBOX").trim();
	return mbox.toUpperCase() !== "INBOX";
}

function includeRead(): boolean {
	const flag = envFlag("IMAP_INCLUDE_READ");
	if (flag !== null) return flag;
	return curatedMailbox();
}

function importAll(): boolean {
	const flag = envFlag("IMAP_IMPORT_ALL");
	if (flag !== null) return flag;
	return curatedMailbox();
}

function ignoreSubstrings(): string[] {
	const raw =
		process.env.IMAP_IGNORE_SENDERS ||
		"noreply,no-reply,mailer-daemon,postmaster,google.com,accounts.google.com";
	return raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

function rfqKeywords(): string[] {
	const raw =
		process.env.IMAP_RFQ_KEYWORDS ||
		"rfq,request for quot,quotation,quote,enquiry,enquiries,inquiry,requirement,tender,proforma,offer,price,pricing,supply,budgetary,recuperator,burner,furnace,heat exchanger,oven,dryer,kiln,regenerat,combustion,thermal,heater,preheater,boiler";
	return raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

function isInternalAddr(addr: string): boolean {
	const e = (addr || "").trim().toLowerCase();
	return INTERNAL_DOMAINS.some((d) => e.endsWith("@" + d));
}

function extractPhone(text: string): string {
	const regex = /\+?\d[\d\s\-().]{8,}\d/g;
	let match;
	while ((match = regex.exec(text || "")) !== null) {
		const candidate = match[0].trim();
		const digits = candidate.replace(/\D/g, "");
		if (digits.length >= 10 && digits.length <= 13) {
			return candidate.substring(0, 100);
		}
	}
	return "";
}

/**
 * Re-decode a byte-preserving (latin1) string as UTF-8.
 * Returns the input untouched when it is pure ASCII or when the bytes are not valid
 * UTF-8, so a message in some other charset degrades to readable-if-imperfect text
 * rather than to replacement characters.
 */
function decodeLatin1ToUtf8(text: string): string {
	if (!text || !/[\u0080-\uFFFF]/.test(text)) return text;
	try {
		const converted = Buffer.from(text, "latin1").toString("utf8");
		const replacements = (converted.match(/\uFFFD/g) || []).length;
		return replacements > 2 ? text : converted;
	} catch (e) {
		return text;
	}
}

export function decodeQuotedPrintable(input: string): string {
	if (!input) return "";

	let text = input.replace(/=\s*[\r\n]+/g, "");

	const bytes: number[] = [];
	for (let i = 0; i < text.length; i++) {
		if (
			text[i] === "=" &&
			i + 2 < text.length &&
			/[0-9A-Fa-f]{2}/.test(text.substring(i + 1, i + 3))
		) {
			const code = parseInt(text.substring(i + 1, i + 3), 16);
			if (code === 0x91 || code === 0x92) {
				bytes.push(0x27);
			} else if (code === 0x93 || code === 0x94) {
				bytes.push(0x22);
			} else if (code === 0x96 || code === 0x97) {
				bytes.push(0x2d);
			} else if (code === 0x85) {
				bytes.push(0x2e, 0x2e, 0x2e);
			} else if (code === 0xa0) {
				bytes.push(0x20);
			} else {
				bytes.push(code);
			}
			i += 2;
		} else {
			const charCode = text.charCodeAt(i);
			if (charCode < 128) {
				bytes.push(charCode);
			} else {
				const buf = Buffer.from(text[i], "utf8");
				for (const b of buf) {
					bytes.push(b);
				}
			}
		}
	}

	return Buffer.from(bytes)
		.toString("utf8")
		.replace(/\uFFFD/g, "'")
		.replace(/[\uFEFF\u200B\u200C\u200D\u200E\u200F\u0007]/g, "")
		.replace(/=\s+/g, "")
		.replace(/\s+=/g, "")
		.trim();
}

export interface ParsedAttachment {
	filename: string;
	contentType: string;
	data: Buffer;
}

interface MimeParsed {
	html: string;
	plain: string;
	attachments: ParsedAttachment[];
}

function getBoundaryHeader(text: string): string {
	if (!text) return "";
	const match = text.match(
		/boundary\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;\r\n]+))/i,
	);
	if (!match) return "";
	return (match[1] || match[2] || match[3] || "").trim();
}

function extractMimePart(rawPart: string, depth = 0): MimeParsed {
	const result: MimeParsed = { html: "", plain: "", attachments: [] };
	if (!rawPart || depth > 10) return result;

	const sep = rawPart.search(/\r?\n\r?\n/);
	const headerSection = sep !== -1 ? rawPart.substring(0, sep) : rawPart;
	const bodySection =
		sep !== -1 ? rawPart.substring(sep).trim() : rawPart.trim();

	const ctMatch = headerSection.match(/Content-Type:\s*([^\s;]+)/i);
	const ct = ctMatch ? ctMatch[1].toLowerCase() : "text/plain";

	if (ct.startsWith("multipart/")) {
		const boundary = getBoundaryHeader(headerSection);
		if (!boundary) return result;

		const parts = rawPart.split("--" + boundary);

		for (const part of parts) {
			const trimmed = part.trim();
			if (!trimmed || trimmed === "--" || trimmed.startsWith("--")) continue;

			const partSep = trimmed.search(/\r?\n\r?\n/);
			const partHeader =
				partSep !== -1 ? trimmed.substring(0, partSep) : trimmed;

			const partCtMatch = partHeader.match(/Content-Type:\s*([^\s;]+)/i);
			const partCt = partCtMatch ? partCtMatch[1].toLowerCase() : "";

			if (partCt.startsWith("multipart/")) {
				const hasChildBoundary = Boolean(getBoundaryHeader(partHeader));
				if (hasChildBoundary && depth < 10) {
					const nested = extractMimePart(trimmed, depth + 1);
					if (nested.html) {
						result.html = result.html
							? `${result.html}<br><hr style="border:0;border-top:1px dashed #cbd5e1;margin:12px 0;"><br>${nested.html}`
							: nested.html;
					}
					if (nested.plain) {
						result.plain = result.plain
							? `${result.plain}\n\n---\n\n${nested.plain}`
							: nested.plain;
					}
					result.attachments.push(...nested.attachments);
				}
				continue;
			}

			if (partSep === -1) continue;
			const leafHeader = partHeader.replace(/\r?\n[ \t]+/g, " ");
			const bodyRaw = trimmed.substring(partSep).trim();
			if (!bodyRaw) continue;

			const teMatch = leafHeader.match(/Content-Transfer-Encoding:\s*(\S+)/i);
			const transferEncoding = teMatch ? teMatch[1].toLowerCase() : "";

			const cdMatch = leafHeader.match(/Content-Disposition:[^\r\n]*/i);
			const filenameMatch =
				leafHeader.match(/(?:filename|name)\s*=\s*"?([^";\r\n]+)"?/i) ||
				trimmed.match(/(?:filename|name)\s*=\s*"?([^";\r\n]+)"?/i);
			const filename = filenameMatch ? filenameMatch[1].trim() : "";
			const isAttachment =
				/attachment/i.test(cdMatch?.[0] || "") || Boolean(filename);
			const isInline = /inline/i.test(cdMatch?.[0] || "") && Boolean(filename);

			const isBinary =
				Boolean(filename) ||
				isAttachment ||
				isInline ||
				/^(image|audio|video|application|font)\//i.test(partCt) ||
				(transferEncoding === "base64" &&
					partCt !== "text/plain" &&
					partCt !== "text/html");

			if (isBinary) {
				try {
					let buf: Buffer;
					if (transferEncoding === "base64") {
						const rawBase64 = bodyRaw.split(/\r?\n--/)[0] || bodyRaw;
						const cleanBase64 = rawBase64.replace(/[^A-Za-z0-9+/=]/g, "");
						buf = Buffer.from(cleanBase64, "base64");
					} else if (transferEncoding === "quoted-printable") {
						buf = Buffer.from(decodeQuotedPrintable(bodyRaw), "binary");
					} else {
						buf = Buffer.from(bodyRaw, "binary");
					}

					if (buf.length > 0) {
						let ext = "bin";
						if (
							partCt.includes("zip") ||
							(filename && filename.toLowerCase().endsWith(".zip"))
						)
							ext = "zip";
						else if (
							partCt.includes("rar") ||
							(filename && filename.toLowerCase().endsWith(".rar"))
						)
							ext = "rar";
						else if (
							partCt.includes("pdf") ||
							(filename && filename.toLowerCase().endsWith(".pdf"))
						)
							ext = "pdf";
						else if (partCt.split("/")[1]) ext = partCt.split("/")[1];

						const uniqueIdx = result.attachments.length + 1;
						const name =
							filename || `attachment_${Date.now()}_${uniqueIdx}.${ext}`;
						result.attachments.push({
							filename: name,
							contentType: partCt || "application/octet-stream",
							data: buf,
						});
					}
				} catch (e) {
					console.error("[InboxService] Attachment decoding error:", e);
				}
				continue;
			}

			let decoded = bodyRaw;
			if (transferEncoding === "quoted-printable") {
				decoded = decodeQuotedPrintable(bodyRaw);
			} else if (transferEncoding === "base64") {
				decoded = Buffer.from(bodyRaw, "base64").toString("utf8");
			} else {
				// 7bit / 8bit / binary arrive as raw bytes held in a latin1 string (the
				// socket buffer is latin1 so IMAP literal lengths stay exact), so text
				// parts need one latin1 -> utf8 pass or non-ASCII turns into mojibake.
				decoded = decodeLatin1ToUtf8(bodyRaw);
			}

			if (partCt === "text/html") {
				result.html = result.html ? `${result.html}<br>${decoded}` : decoded;
			} else if (partCt === "text/plain") {
				result.plain = result.plain ? `${result.plain}\n\n${decoded}` : decoded;
			}
		}

		return result;
	}

	const hasMimeHeaders = Boolean(
		ctMatch || headerSection.match(/Content-Transfer-Encoding:|MIME-Version:/i),
	);
	const targetText = hasMimeHeaders ? bodySection : rawPart;

	let decodedBody = targetText;
	const teMatch = headerSection.match(/Content-Transfer-Encoding:\s*(\S+)/i);
	const transferEncoding = teMatch ? teMatch[1].toLowerCase() : "";
	if (transferEncoding === "quoted-printable") {
		decodedBody = decodeQuotedPrintable(targetText);
	} else if (transferEncoding === "base64") {
		decodedBody = Buffer.from(targetText, "base64").toString("utf8");
	} else {
		// Single-part 7bit/8bit message: same latin1 -> utf8 pass as the multipart path.
		decodedBody = decodeLatin1ToUtf8(targetText);
	}

	if (ct === "text/html") result.html = decodedBody;
	else result.plain = decodedBody;
	return result;
}

export function cleanMimeRemnants(text: string): string {
	if (!text) return "";
	// Normalise line endings first so all regexes work on \n only
	const safeInput = (text.length > 150000 ? text.substring(0, 150000) : text)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
	try {
		return safeInput
			.replace(
				/This is a multipart message in MIME format\.?\s*(?:boundary=.*)?/gim,
				"",
			)
			.replace(/^--?=?[_a-zA-Z0-9.-]+.*$/gm, "")
			.replace(/_NextPart_[a-zA-Z0-9._-]+(?:--)?/g, "")
			.replace(/\b[A-F0-9]{10,}_?\b/g, "")
			.replace(/--+[a-zA-Z0-9._=-]+/g, "")
			.replace(
				/^\s*(?:Content-Type|Content-Transfer-Encoding|Content-Disposition|Content-ID|MIME-Version|X-Attachment-Id|X-GM-MSGID|X-Google-DKIM):\s*.*$/gim,
				"",
			)
			.replace(/^\s*(?:filename|name)\s*=\s*"?[^";\r\n]+"?.*$/gim, "")
			.replace(/\bcharset="?[a-z0-9_-]+"?/gim, "")
			// Remove standalone base64 lines (40+ chars of only base64 chars)
			.replace(/^[A-Za-z0-9+/=]{40,}$/gm, "")
			// Remove long embedded base64 blobs
			.replace(/(?:^|\n)[A-Za-z0-9+/=\n]{200,}/g, "")
			// Collapse 3+ consecutive blank lines → 1 blank line
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	} catch (err) {
		return (safeInput || "").substring(0, 10000);
	}
}

export function extractMimeWithAttachments(rawMime: string): {
	body: string;
	attachments: ParsedAttachment[];
} {
	if (!rawMime) return { body: "", attachments: [] };

	try {
		// Framing-aware: servers reply to BODY.PEEK[] with the item named BODY[], and
		// may list FLAGS(...) before it, so a fixed "BODY.PEEK[]" pattern silently failed.
		let text = stripImapFraming(rawMime);

		const parsed = extractMimePart(text);

		// Prefer HTML over plain text. If we have HTML, store it directly without
		// running cleanMimeRemnants (which is designed for raw MIME text and
		// would corrupt HTML tags and inline styles).
		let body: string;
		const isHtmlBody = Boolean(parsed.html && parsed.html.trim());
		if (isHtmlBody) {
			// Trim any raw MIME artefacts that appear AFTER the HTML closing tag
			const htmlEndIdx = parsed.html.lastIndexOf("</html>");
			body = htmlEndIdx !== -1
				? parsed.html.substring(0, htmlEndIdx + 7)
				: parsed.html.trim();
		} else if (parsed.plain) {
			// For plain text, decode QP then clean MIME remnants
			body = cleanMimeRemnants(decodeQuotedPrintable(parsed.plain));
		} else {
			body = "";
		}

		if (parsed.attachments.length === 0) {
			try {
				const fnRegex =
					/(?:filename|name)\s*=\s*"?([^";\r\n]+\.(?:zip|rar|7z|pdf|docx?|xlsx?|pptx?|msg|eml|png|jpe?g))"?/gi;
				let fnMatch;
				while ((fnMatch = fnRegex.exec(text)) !== null) {
					const fn = fnMatch[1].trim();
					if (!fn) continue;
					const exists = parsed.attachments.some(
						(a) => a.filename.toLowerCase() === fn.toLowerCase(),
					);
					if (exists) continue;

					const matchIdx = fnMatch.index;
					const endIdx = Math.min(text.length, matchIdx + 3000000);
					const afterHeader = text.substring(matchIdx, endIdx);
					const sepIdx = afterHeader.search(/\r?\n\r?\n/);
					if (sepIdx !== -1) {
						const payloadSection =
							afterHeader.substring(sepIdx + 2).split(/\r?\n--/)[0] || "";
						const cleanBase64 = payloadSection.replace(/[^A-Za-z0-9+/=]/g, "");
						if (cleanBase64.length > 40) {
							try {
								const buf = Buffer.from(cleanBase64, "base64");
								if (buf.length > 0) {
									let ct = "application/octet-stream";
									const fnLower = fn.toLowerCase();
									if (fnLower.endsWith(".zip")) ct = "application/zip";
									else if (fnLower.endsWith(".pdf")) ct = "application/pdf";
									parsed.attachments.push({
										filename: fn,
										contentType: ct,
										data: buf,
									});
								}
							} catch (e) { }
						}
					}
				}
			} catch (scannerErr) {
				console.error(
					"[InboxService] Fallback attachment scanner error:",
					scannerErr,
				);
			}
		}

		// Fallback: if we still have no body, clean the entire raw text
		if (!body) {
			body = cleanMimeRemnants(text);
		}

		return { body: body.substring(0, 150000), attachments: parsed.attachments };
	} catch (error) {
		console.error("[InboxService] Error in extractMimeWithAttachments:", error);
		return {
			body: cleanMimeRemnants(rawMime).substring(0, 150000),
			attachments: [],
		};
	}
}

export function extractCleanEmailBody(rawMime: string): string {
	if (!rawMime) return "";
	const isRawMime =
		/^\*\s+\d+\s+FETCH|Content-Type:|MIME-Version:|Content-Transfer-Encoding:/i.test(
			rawMime,
		);
	if (!isRawMime) return cleanMimeRemnants(rawMime);
	return extractMimeWithAttachments(rawMime).body;
}

// ---------------------------------------------------------------------------
// IMAP response framing
// ---------------------------------------------------------------------------

/**
 * A literal inside an untagged IMAP response: the server announces the payload with
 * a marker at the END of a line - "* 183 FETCH (BODY[] {18345}" - then sends exactly
 * that many bytes. Because the buffer is accumulated as latin1, one string char is
 * one byte and the declared length can be trusted as an offset.
 */
interface ImapLiteral {
	/** Item name the server used: BODY[], BODY.PEEK[], BODY[HEADER], RFC822... */
	item: string;
	/** Payload size in bytes as declared by the server. */
	bytes: number;
	/** Offset where the payload bytes begin. */
	start: number;
}

const LITERAL_MARKER_RE = /\{(\d+)([+*])?\}[ \t]*\r?\n/g;
const LITERAL_ITEM_RE =
	/(BODY(?:\.PEEK)?(?:\[[^\]]*\])?|BINARY(?:\[[^\]]*\])?|RFC822(?:\.HEADER|\.TEXT)?)\s*$/i;

function findImapLiterals(raw: string): ImapLiteral[] {
	const found: ImapLiteral[] = [];
	LITERAL_MARKER_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = LITERAL_MARKER_RE.exec(raw)) !== null) {
		// Only treat it as a literal when the text introducing it ends with a MIME
		// item name. "{12}" appearing inside message content never does, so random
		// braces in a body cannot be mistaken for protocol framing.
		const lineStart = raw.lastIndexOf("\n", match.index) + 1;
		const introducer = raw.substring(lineStart, match.index);
		const itemMatch = LITERAL_ITEM_RE.exec(introducer);
		if (!itemMatch) continue;
		found.push({
			item: itemMatch[1].toUpperCase(),
			bytes: parseInt(match[1], 10),
			start: match.index + match[0].length,
		});
	}
	return found;
}

/**
 * Pull the MIME source out of a raw FETCH response.
 *
 * The previous code matched only the literal string "BODY.PEEK[]", but servers answer
 * that command with the item named "BODY[]" (Gmail, Outlook) and sometimes prefix other
 * items first, e.g. "* 183 FETCH (FLAGS (\Seen) BODY[] {N}". When the match failed, the
 * protocol line stayed glued to the front of the payload, the header block was never
 * found, and the RFQ was saved with subject "(no subject)" and "* 183 FETCH (BODY[] {0"
 * as its body. Reading the declared byte count instead of pattern-matching the name
 * handles every variant, and tells us when the download was cut short.
 */
export function extractMimePayload(raw: string): {
	mime: string;
	complete: boolean;
	declaredBytes: number;
} {
	if (!raw) return { mime: "", complete: false, declaredBytes: 0 };

	const literals = findImapLiterals(raw);
	if (literals.length === 0) return { mime: "", complete: false, declaredBytes: 0 };

	// Widest literal wins: BODY[] holds the whole message, while a
	// BODY[HEADER.FIELDS (...)] subset in the same response is smaller.
	let best = literals[0];
	for (const candidate of literals) {
		if (candidate.bytes > best.bytes) best = candidate;
	}

	const available = raw.length - best.start;
	const usable = Math.min(best.bytes, available);
	let mime = raw.substring(best.start, best.start + usable);

	// Defensive: if the declared length ran past the literal (some servers include the
	// closing ")" in the span), drop the completion line that follows the payload.
	const tail = mime.substring(Math.max(0, mime.length - 200));
	const completionInTail = /\)\s*A\d+\s+(?:OK|NO|BAD)\b/i.exec(tail);
	if (completionInTail) {
		mime = mime.substring(0, mime.length - (tail.length - completionInTail.index));
	}

	return {
		mime,
		complete: usable >= best.bytes,
		declaredBytes: best.bytes,
	};
}

/**
 * Remove IMAP framing from text that may already be stored in the database.
 * Used by the parser as a last-line guard and by cleanDbEmailBodies to repair rows
 * written before the fetch was fixed.
 */
export function stripImapFraming(raw: string): string {
	if (!raw) return "";
	let text = raw
		// "* 183 FETCH (BODY[] {18345}" with any leading item list, e.g. FLAGS (...)
		.replace(/^\*\s*\d+\s+FETCH\s*\([^{]*?\{\d+[+*]?\}[ \t]*\r?\n/i, "")
		// "...)" + "A20 OK FETCH completed." trailing the payload
		.replace(/\)\s*A\d+\s+(?:OK|NO|BAD)\b[\s\S]*$/i, "");
	// A download cut off before the literal arrived leaves the framing line on its own.
	// Drop it too, so no stored row can ever render "* 183 FETCH (BODY[] {0" as a body.
	text = text
		.replace(/^\s*\*\s*\d+\s+FETCH\b[^\r\n]*\r?\n?/i, "")
		// a bare completion line, if the closing paren was already stripped
		.replace(/^\s*A\d+\s+(?:OK|NO|BAD)\b[\s\S]*$/i, "");
	return text.trim();
}

function decodeHeader(headerStr: string): string {
	if (!headerStr) return "";
	let result = headerStr.replace(
		/=\?([^?]+)\?([QB])\?([^?]+)\?=/gi,
		(_, charset, encoding, text) => {
			try {
				if (encoding.toUpperCase() === "B") {
					return Buffer.from(text, "base64").toString("utf8");
				} else if (encoding.toUpperCase() === "Q") {
					const qText = text.replace(/_/g, " ");
					return decodeQuotedPrintable(qText);
				}
			} catch (e) {
				return text;
			}
			return text;
		},
	);
	if (result.includes("=")) {
		result = decodeQuotedPrintable(result);
	}
	return result.trim();
}

function companyFromEmail(addr: string): string {
	if (!addr || !addr.includes("@")) return "";
	const lowerAddr = addr.trim().toLowerCase();
	if (isInternalAddr(lowerAddr)) return "";
	const domain = lowerAddr.split("@")[1];
	if (!domain || GENERIC_DOMAINS.has(domain)) return "";

	const parts = domain.split(".");
	while (
		parts.length > 1 &&
		DOMAIN_DROP.has(parts[parts.length - 1].toLowerCase())
	) {
		parts.pop();
	}
	const name = parts.length ? parts[parts.length - 1] : "";
	if (!name || isInternalName(name)) return "";
	return name.replace(/-/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
}

export function parseForwardedSender(text: string): [string, string] {
	if (!text) return ["", ""];

	// 1. Decode HTML entities FIRST so &lt; and &gt; become < and >
	let cleanText = text
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&")
		.replace(/&nbsp;/gi, " ");

	// 2. Protect angle-bracketed email addresses (e.g. <user@domain.com>) from HTML tag stripping
	cleanText = cleanText.replace(/<([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})>/g, "___EMAIL_START___$1___EMAIL_END___");

	// 3. Strip HTML tags
	cleanText = cleanText
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(div|p|tr|li|h[1-6])>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/___EMAIL_START___/g, "<")
		.replace(/___EMAIL_END___/g, ">");

	const lines = cleanText.split(/\r?\n/);
	let fallback: [string, string] = ["", ""];

	for (const line of lines) {
		const trimmed = line.trim();

		// Match "From:", "De:", "Von:", "Forwarded message from:", "Sent by:"
		const fromMatch = trimmed.match(/^(?:>|\s)*(?:from|de|von|forwarded message from|sent by)\s*:\s*(.+)$/i);
		if (!fromMatch) {
			// Also match inline "On <Date> ... <email> wrote:" header
			const wroteMatch = trimmed.match(/^(?:>|\s)*on\s+.*?\s+wrote\s*:\s*$/i) || trimmed.match(/^(?:>|\s)*on\s+.*?\s+([^\s<]+@[^\s>]+)\s+wrote\s*:/i);
			if (wroteMatch) {
				const emailM = trimmed.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/);
				if (emailM && !isInternalAddr(emailM[0])) {
					let nameM = "";
					const angleM = trimmed.match(/on\s+.*?\s+([^<]+)<[^>]+>/i);
					if (angleM && angleM[1]) nameM = angleM[1].replace(/^(?:On|at|\d{1,4}|[\s,:-])+/i, "").trim();
					return [isInternalName(nameM) ? "" : nameM, emailM[0].toLowerCase().trim()];
				}
			}
			continue;
		}

		const content = fromMatch[1].trim();

		// Extract email
		const emailMatch = content.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/);
		if (!emailMatch) continue;

		const email = emailMatch[0].toLowerCase().trim();

		// Extract name
		let name = "";
		const angleMatch = content.match(/^(.*?)\s*<[^>]+>/);
		const mailtoMatch = content.match(/^(.*?)\s*\[\s*mailto\s*:\s*[^\]]+\s*\]/i);

		if (angleMatch && angleMatch[1].trim()) {
			name = angleMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, "");
		} else if (mailtoMatch && mailtoMatch[1].trim()) {
			name = mailtoMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, "");
		} else {
			const parts = content.split(emailMatch[0]);
			if (parts[0] && parts[0].trim()) {
				name = parts[0].trim().replace(/^["'\s<(\[]+|["'\s>)\]]+$/g, "");
			}
		}

		if (name.toLowerCase().includes("from:") || name.toLowerCase().includes("de:") || name.includes("@") || isInternalName(name)) {
			name = "";
		}

		if (isInternalAddr(email)) {
			if (!fallback[1]) fallback = [name, email];
			continue;
		}

		return [name, email];
	}

	// Fallback: If no external email was found in From: lines, scan cleanText for any non-internal, non-ignored email address
	if (!fallback[1] || isInternalAddr(fallback[1])) {
		const allEmails = cleanText.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/g) || [];
		const ignoreEmails = ignoreSubstrings();
		for (const em of allEmails) {
			const lower = em.toLowerCase().trim();
			if (!isInternalAddr(lower) && !ignoreEmails.some((ig) => lower.includes(ig))) {
				return ["", lower];
			}
		}
	}

	return fallback;
}

function isInternalName(name: string): boolean {
	if (!name) return false;
	const lower = name.toLowerCase().trim();
	const internalKeywords = [
		"nutan",
		"shikha",
		"west",
		"encon",
		"mdo",
		"admin",
		"thermal",
		"co",
		"pm",
		"puneet",
		"rfq",
		"vbm",
	];
	return internalKeywords.some((k) => lower.includes(k));
}

export function extractCustomerDetailsFromBody(
	body: string,
	senderEmail: string,
	senderName: string,
): { companyName: string; contactPerson: string; mobile: string } {
	if (!body) {
		return { companyName: "Email enquiry", contactPerson: "", mobile: "" };
	}

	let cleanText = body
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&")
		.replace(/&nbsp;/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(div|p|tr|li|h[1-6])>/gi, "\n")
		.replace(/<[^>]+>/g, " ");

	const lines = cleanText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

	let extractedCompany = "";
	let extractedContact = "";
	let extractedMobile = "";

	for (const line of lines) {
		if (!extractedCompany) {
			const compMatch = line.match(/^(?:company\s*name|company|organization|org|m\/s\.?|firm|unit|factory|client)\s*[:\-]\s*(.+)$/i);
			if (compMatch && compMatch[1]) {
				const candidate = compMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, "");
				if (candidate && !isInternalName(candidate) && candidate.length > 2 && candidate.length < 100) {
					extractedCompany = candidate;
				}
			}
		}

		if (!extractedContact) {
			const contactMatch = line.match(/^(?:contact\s*person|contact\s*name|kind\s*attn|attn|attention|contact)\s*[:\-]\s*(.+)$/i);
			if (contactMatch && contactMatch[1]) {
				const candidate = contactMatch[1].trim().replace(/^["'\s]+|["'\s]+$/g, "");
				if (candidate && !isInternalName(candidate) && !candidate.includes("@") && candidate.length > 2 && candidate.length < 60) {
					extractedContact = candidate;
				}
			}
		}

		if (!extractedMobile) {
			const phoneMatch = line.match(/^(?:mobile|phone|tel|cell|mob|ph)\s*[:\-]\s*([\d\s\-+().]{10,})$/i);
			if (phoneMatch && phoneMatch[1]) {
				const digits = phoneMatch[1].replace(/\D/g, "");
				if (digits.length >= 10 && digits.length <= 13) {
					extractedMobile = phoneMatch[1].trim();
				}
			}
		}
	}

	let finalCompany = extractedCompany;
	if (!finalCompany && senderEmail && !isInternalAddr(senderEmail)) {
		finalCompany = companyFromEmail(senderEmail);
	}
	if (!finalCompany && senderName && !isInternalName(senderName) && !GENERIC_NAMES.has(senderName.toLowerCase())) {
		finalCompany = senderName;
	}
	if (!finalCompany || isInternalName(finalCompany)) {
		finalCompany = "Email enquiry";
	}

	let finalContact = extractedContact;
	if (!finalContact && senderName && !isInternalName(senderName)) {
		finalContact = senderName;
	}

	let finalMobile = extractedMobile;
	if (!finalMobile) {
		const bodyPhone = extractPhone(cleanText);
		if (bodyPhone) {
			finalMobile = bodyPhone;
		}
	}

	return {
		companyName: finalCompany,
		contactPerson: finalContact,
		mobile: finalMobile,
	};
}

export function resolveSender(
	subject: string,
	fromName: string,
	fromEmail: string,
	body: string,
): [string, string, string] {
	const isFwd =
		/^\s*(fwd|fw|\[fwd\])\s*:/i.test(subject || "") ||
		(body || "").toLowerCase().includes("forwarded message") ||
		(body || "").toLowerCase().includes("---------- forwarded");
	const isRelay = isInternalAddr(fromEmail);

	let finalSub = subject;
	let finalName = isInternalAddr(fromEmail) || isInternalName(fromName) ? "" : fromName;
	let finalEmail = fromEmail;

	if (isFwd || isRelay) {
		const [oName, oEmail] = parseForwardedSender(body);
		if (oEmail && !isInternalAddr(oEmail)) {
			finalEmail = oEmail;
			finalName = oName && !isInternalName(oName) ? oName : "";
			finalSub = (subject || "").replace(/^\s*(fwd|fw|\[fwd\])\s*:\s*/gi, "").trim();
		}
	}

	if (isInternalAddr(finalEmail)) {
		finalEmail = "";
		finalName = "";
	} else if (isInternalName(finalName)) {
		finalName = "";
	}

	return [finalSub, finalName, finalEmail];
}

export function extractTenderRef(text: string): string {
	if (!text) return "";
	// 1. Prioritize explicit GeM bid numbers (e.g. GEM/2026/B/8341935)
	const gemMatch = text.match(/\bGEM\/\d{4}\/[A-Z]\/\d+\b/i);
	if (gemMatch) return gemMatch[0].trim().toLowerCase();

	// 2. Explicit RFQ references with digits (e.g. RFQ-2026-001)
	const rfqMatch = text.match(/\bRFQ[-_]?\d{4}[-_]?\d+\b/i);
	if (rfqMatch) return rfqMatch[0].trim().toLowerCase();

	// 3. Explicit Tender No / Ref with at least one digit so phrases like "Tender Enquiry" don't match
	const tenderMatch = text.match(
		/\bTender\s*(?:No\.?|Ref\.?|Reference|ID)\s*[:.#-]?\s*([A-Za-z0-9\/_-]*\d[A-Za-z0-9\/_-]*)/i,
	);
	if (tenderMatch && tenderMatch[1] && tenderMatch[1].length >= 4) {
		return tenderMatch[1].trim().toLowerCase();
	}

	return "";
}

export function isRfq(subject: string, body: string): boolean {
	const keywords = rfqKeywords();
	if (keywords.length === 0) return true;
	const text = `${subject}\n${body}`.toLowerCase();
	return keywords.some((k) => text.includes(k));
}

export function isNoise(
	sender: string,
	subject: string,
	body: string,
	ignore: string[],
): boolean {
	const s = (sender || "").toLowerCase();
	if (ignore.some((sub) => s.includes(sub))) return true;
	if (importAll()) return false;
	return !isRfq(subject, body);
}

function parseMimeMessage(raw: string): ParsedEmail {
	try {
		// Defensive: callers now hand over clean MIME, but stored rows and the
		// header-only path can still carry "* N FETCH (...) {N}" framing.
		const source = stripImapFraming(raw);
		const lines = source.split(/\r?\n/);
		const headers: Record<string, string> = {};
		let currentHeader = "";
		let bodyStartIndex = lines.length;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (line === "") {
				bodyStartIndex = i + 1;
				break;
			}
			if (/^\s+/.test(line) && currentHeader) {
				headers[currentHeader] += " " + line.trim();
			} else {
				const colonIdx = line.indexOf(":");
				if (colonIdx > 0) {
					currentHeader = line.substring(0, colonIdx).toLowerCase();
					headers[currentHeader] = line.substring(colonIdx + 1).trim();
				}
			}
		}

		const fromRaw = headers["from"] || "";
		let fromName = "";
		let fromEmail = "";

		const angleMatch = fromRaw.match(/^(.*)<([^>]+)>/);
		if (angleMatch) {
			fromName = decodeHeader(angleMatch[1].trim().replace(/^"|"$/g, ""));
			fromEmail = angleMatch[2].trim();
		} else {
			fromEmail = fromRaw.trim();
		}

		let dateStr = "";
		if (headers["date"]) {
			try {
				const d = new Date(headers["date"]);
				if (!isNaN(d.getTime())) {
					dateStr = d.toISOString().split("T")[0];
				}
			} catch (e) { }
		}

		const subject = decodeHeader(headers["subject"] || "");
		const messageId = decodeHeader(headers["message-id"] || "").trim();
		const inReplyTo = decodeHeader(headers["in-reply-to"] || "").trim();
		const references = decodeHeader(headers["references"] || "").trim();

		const { body, attachments } = extractMimeWithAttachments(source);

		return {
			messageId,
			inReplyTo,
			references,
			fromName,
			fromEmail,
			subject,
			body,
			date: dateStr,
			attachments,
		};
	} catch (err) {
		console.error("[InboxService] Error parsing MIME message:", err);
		return {
			messageId: "",
			inReplyTo: "",
			references: "",
			fromName: "",
			fromEmail: "",
			subject: "",
			body: cleanMimeRemnants(raw).substring(0, 150000),
			date: "",
			attachments: [],
		};
	}
}

class SimpleImapClient {
	private client: tls.TLSSocket | null = null;
	// Byte-safe response accumulation. latin1 keeps exactly one char per received
	// byte, so IMAP "{N}" literal lengths can be validated against what actually
	// arrived. Decoding each chunk as utf8 instead corrupts any multi-byte character
	// that straddles a TLS chunk boundary - which is why fat messages with attachments
	// broke while short plain-text ones parsed fine.
	private buffer = "";
	private bufferBytes = 0;
	private tagIndex: number = 1;

	constructor(
		private host: string,
		private port: number,
	) { }

	public isConnected(): boolean {
		return Boolean(this.client && !this.client.destroyed && this.client.writable);
	}

	public async connect(): Promise<void> {
		if (this.client) {
			try {
				if (!this.client.destroyed) this.client.destroy();
			} catch (e) { }
		}
		this.buffer = "";
		this.bufferBytes = 0;
		return new Promise((resolve, reject) => {
			let isResolved = false;
			const timeout = setTimeout(() => {
				if (!isResolved) {
					isResolved = true;
					if (this.client) this.client.destroy();
					reject(new Error("IMAP connection timeout (15s)"));
				}
			}, 15000);

			this.client = tls.connect(
				this.port,
				this.host,
				{ rejectUnauthorized: false },
				() => {
					if (!isResolved) {
						isResolved = true;
						clearTimeout(timeout);
						resolve();
					}
				},
			);

			this.client.on("data", (chunk: Buffer) => {
				this.buffer += chunk.toString("latin1");
				this.bufferBytes += chunk.length;
			});

			this.client.on("error", (err) => {
				if (!isResolved) {
					isResolved = true;
					clearTimeout(timeout);
					reject(err);
				}
			});
		});
	}

	public async ensureConnected(user: string, pass: string, mailbox: string): Promise<void> {
		if (!this.isConnected()) {
			console.log(`[InboxService] Re-establishing IMAP connection to mailbox "${mailbox}"...`);
			await this.connect();
			await this.sendCommand(`LOGIN "${user}" "${pass}"`);
			await this.sendCommand(`SELECT "${mailbox}"`);
		}
	}

	public async sendCommand(cmd: string, timeoutMs = 60000): Promise<string> {
		const tag = `A${this.tagIndex++}`;
		const fullCmd = `${tag} ${cmd}\r\n`;
		this.buffer = "";
		this.bufferBytes = 0;

		return new Promise((resolve, reject) => {
			if (!this.client || this.client.destroyed || !this.client.writable) {
				return reject(new Error("IMAP Client not connected"));
			}

			let isFinished = false;

			const timer = setTimeout(() => {
				if (!isFinished) {
					isFinished = true;
					clearInterval(checkInterval);
					if (this.client) {
						this.client.removeListener("error", onError);
						this.client.removeListener("close", onClose);
					}
					reject(new Error(`IMAP command timeout (${cmd.substring(0, 30)})`));
				}
			}, timeoutMs);

			const onError = (err: Error) => {
				if (!isFinished) {
					isFinished = true;
					clearTimeout(timer);
					clearInterval(checkInterval);
					if (this.client) this.client.removeListener("close", onClose);
					reject(err);
				}
			};

			const onClose = () => {
				if (!isFinished) {
					isFinished = true;
					clearTimeout(timer);
					clearInterval(checkInterval);
					if (this.client) this.client.removeListener("error", onError);
					reject(new Error("IMAP connection closed by server"));
				}
			};

			this.client.once("error", onError);
			this.client.once("close", onClose);

			this.client.write(fullCmd, (err) => {
				if (err && !isFinished) {
					isFinished = true;
					clearTimeout(timer);
					clearInterval(checkInterval);
					if (this.client) {
						this.client.removeListener("error", onError);
						this.client.removeListener("close", onClose);
					}
					reject(err);
				}
			});

			const checkInterval = setInterval(() => {
				if (isFinished) {
					clearInterval(checkInterval);
					return;
				}
				// Safety Memory Guard: Abort single message fetch if raw payload exceeds 50MB
				if (this.bufferBytes > 50 * 1024 * 1024) {
					isFinished = true;
					clearTimeout(timer);
					clearInterval(checkInterval);
					if (this.client) {
						this.client.removeListener("error", onError);
						this.client.removeListener("close", onClose);
					}
					this.buffer = "";
					this.bufferBytes = 0;
					return reject(
						new Error("IMAP message payload exceeds max size limit (50MB)"),
					);
				}

				// Only the tail can hold the tagged completion line. Testing the whole
				// multi-megabyte buffer twice per 100ms tick was stalling large fetches.
				const tailStr = this.buffer.substring(Math.max(0, this.buffer.length - 400)).trimEnd();

				// Strictly match tagged completion line (e.g., "\r\nA1 OK ...") at the END of the response
				const endStatusRegex = new RegExp(
					`(?:^|\\r?\\n)${tag}\\s+(OK|NO|BAD)\\b[^\\r\\n]*$`,
					"i",
				);

				if (endStatusRegex.test(tailStr)) {
					isFinished = true;
					clearTimeout(timer);
					clearInterval(checkInterval);
					if (this.client) {
						this.client.removeListener("error", onError);
						this.client.removeListener("close", onClose);
					}

					const response = this.buffer;
					this.buffer = "";
					this.bufferBytes = 0;

					const tagOkEndRegex = new RegExp(
						`(?:^|\\r?\\n)${tag}\\s+OK\\b[^\\r\\n]*$`,
						"i",
					);
					if (tagOkEndRegex.test(tailStr)) {
						resolve(response);
					} else {
						reject(new Error(`IMAP Error: ${response.substring(0, 300)}`));
					}
				}
			}, 100);
		});
	}

	/**
	 * FETCH one message and return ONLY its MIME source - no "* 183 FETCH (BODY[] {N}"
	 * framing, no "A20 OK FETCH completed" tail - and only when every declared byte
	 * arrived. A truncated response throws so the caller re-fetches instead of storing
	 * protocol text as an email body.
	 */
	public async fetchMimeMessage(
		sequenceSpec: string,
		timeoutMs = 90000,
	): Promise<string> {
		const raw = await this.sendCommand(
			`FETCH ${sequenceSpec} (BODY.PEEK[])`,
			timeoutMs,
		);
		const { mime, complete, declaredBytes } = extractMimePayload(raw);
		if (!mime.trim()) {
			throw new Error(
				`IMAP FETCH returned no MIME literal for ${sequenceSpec} (server declared ${declaredBytes} bytes)`,
			);
		}
		if (!complete) {
			throw new Error(
				`IMAP FETCH truncated for ${sequenceSpec}: got ${mime.length} of ${declaredBytes} bytes`,
			);
		}
		return mime;
	}

	public close() {
		if (this.client) {
			try {
				if (!this.client.destroyed) {
					this.sendCommand("LOGOUT", 2000).catch(() => { });
					this.client.end();
					this.client.destroy();
				}
			} catch (e) { }
		}
	}
}

export class InboxService {
	private static _isIngesting = false;
	private static lastIngestStats: IngestStats = {
		mailbox: "INBOX",
		includeRead: false,
		matched: 0,
		downloaded: 0,
		skippedKnown: 0,
		skippedNoise: 0,
		created: 0,
		threaded: 0,
	};

	public static isConfigured(): boolean {
		const hasImap = Boolean(process.env.IMAP_USER && process.env.IMAP_PASSWORD);
		const hasOAuth = Boolean(
			process.env.GMAIL_OAUTH_REFRESH_TOKEN &&
			process.env.GMAIL_OAUTH_CLIENT_ID &&
			process.env.GMAIL_OAUTH_CLIENT_SECRET,
		);
		return hasImap || hasOAuth;
	}

	public static getLastIngestStats(): IngestStats {
		return this.lastIngestStats;
	}

	public static async cleanDbEmailBodies(): Promise<number> {
		const enquiries: any[] = await Enquiry.find()
			.select("_id email emailBody contactPerson companyName mobile")
			.lean();
		let cleanedCount = 0;
		for (const e of enquiries) {
			const updates: any = {};
			if (e.emailBody) {
				const cleaned = extractCleanEmailBody(e.emailBody);
				if (cleaned !== e.emailBody) {
					updates.emailBody = cleaned;
				}
			}
			// Fix internal employee details assigned as client details
			const isEmailInternal = isInternalAddr(e.email);
			const isCompanyInternal = isInternalName(e.companyName);
			const isContactInternal = isInternalName(e.contactPerson);

			if (isEmailInternal || isCompanyInternal || isContactInternal) {
				const [sub, fName, fEmail] = resolveSender("", "", e.email || "", e.emailBody || "");
				const details = extractCustomerDetailsFromBody(e.emailBody || "", fEmail, fName);

				if (isEmailInternal) {
					updates.email = fEmail && !isInternalAddr(fEmail) ? fEmail : "";
				}
				if (isCompanyInternal || (!e.companyName || e.companyName === "Email enquiry")) {
					if (details.companyName && !isInternalName(details.companyName)) {
						updates.companyName = details.companyName;
					}
				}
				if (isContactInternal) {
					updates.contactPerson = details.contactPerson && !isInternalName(details.contactPerson) ? details.contactPerson : "";
				}
				if (!e.mobile && details.mobile) {
					updates.mobile = details.mobile;
				}
			}

			if (Object.keys(updates).length > 0) {
				await Enquiry.findByIdAndUpdate(e._id, updates);
				cleanedCount++;
			}
		}
		return cleanedCount;
	}

	public static async ingest(): Promise<number> {
		if (!this.isConfigured()) {
			return 0;
		}

		if (this._isIngesting) {
			console.log("⚠️ [InboxService] Ingestion already in progress. Skipping concurrent run.");
			return 0;
		}

		this._isIngesting = true;

		const host = (process.env.IMAP_HOST || "imap.gmail.com").trim();
		const port = parseInt(process.env.IMAP_PORT || "993", 10);
		const user = (process.env.IMAP_USER || "").trim();
		const password = process.env.IMAP_PASSWORD || "";
		const mailbox = (process.env.IMAP_MAILBOX || "INBOX").trim();

		console.log(
			`✉️ [InboxService] Starting email ingest... Host=${host}:${port}, User=${user || "NOT_SET"}, Mailbox=${mailbox}`,
		);

		const ignore = ignoreSubstrings();
		let created = 0;
		let threaded = 0;
		let skippedKnown = 0;
		let skippedNoise = 0;

		const knownIds = new Set<string>();

		const imap = new SimpleImapClient(host, port);
		try {
			console.log(
				`[InboxService] Connecting to IMAP server ${host}:${port}...`,
			);
			await imap.connect();
			console.log(`[InboxService] IMAP connected. Logging in user ${user}...`);
			await imap.sendCommand(`LOGIN "${user}" "${password}"`);
			console.log(
				`[InboxService] LOGIN successful. Selecting mailbox "${mailbox}"...`,
			);
			await imap.sendCommand(`SELECT "${mailbox}"`);

			// Always SEARCH ALL — we deduplicate against DB using Message-ID envelopes
			// before downloading any full bodies, so read/unread state doesn't matter.
			const searchCmd = "SEARCH ALL";
			console.log(`[InboxService] Running search command: ${searchCmd}...`);
			const searchRes = await imap.sendCommand(searchCmd);
			const allMsgNums: string[] = [];
			const searchMatches = [...searchRes.matchAll(/\*\s+SEARCH\s+([^\r\n]+)/gi)];
			for (const m of searchMatches) {
				if (m[1]) {
					const lineNums = m[1].trim().split(/\s+/).filter((n) => /^\d+$/.test(n));
					allMsgNums.push(...lineNums);
				}
			}

			const defaultLimit = curatedMailbox() ? 0 : 50;
			const fetchLimit =
				process.env.IMAP_FETCH_LIMIT !== undefined
					? parseInt(process.env.IMAP_FETCH_LIMIT, 10)
					: defaultLimit;

			// Work newest-first so recent emails are always processed first
			const candidateNums =
				fetchLimit > 0 && allMsgNums.length > fetchLimit
					? allMsgNums.slice(-fetchLimit)
					: allMsgNums;

			console.log(
				`[InboxService] Found ${allMsgNums.length} total message(s). Candidate batch: ${candidateNums.length} (Limit: ${fetchLimit === 0 ? "UNLIMITED" : fetchLimit})`,
			);

			// ── Phase 1: Fetch envelopes in bulk to get Message-IDs cheaply ──────────
			// Batch into groups of 50 to avoid a single giant IMAP command
			const ENVELOPE_BATCH = 50;
			const newMsgNums: string[] = [];

			for (let b = 0; b < candidateNums.length; b += ENVELOPE_BATCH) {
				const batch = candidateNums.slice(b, b + ENVELOPE_BATCH);
				const setSpec = batch.join(",");
				try {
					await imap.ensureConnected(user, password, mailbox);
					const envRes = await imap.sendCommand(
						`FETCH ${setSpec} (BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])`,
						15000,
					);
					// Build a list of (seqNum → messageId) from this batch response
					const seqMids: Array<{ seq: string; mid: string }> = [];
					const lines = envRes.split(/\r?\n/);
					let currentSeq = "";
					for (const line of lines) {
						const seqMatch = /^\*\s+(\d+)\s+FETCH/i.exec(line);
						if (seqMatch) {
							currentSeq = seqMatch[1];
							continue;
						}
						const midMatch = /^Message-ID:\s*(.+)$/i.exec(line.trim());
						if (midMatch && currentSeq) {
							seqMids.push({ seq: currentSeq, mid: midMatch[1].trim() });
							currentSeq = "";
						}
					}

					const batchMids = seqMids.map((s) => s.mid).filter(Boolean);
					if (batchMids.length > 0) {
						const [processedBatch, enquiriesBatch] = await Promise.all([
							ProcessedMessage.find({ messageId: { $in: batchMids } })
								.select("messageId")
								.lean(),
							Enquiry.find({ sourceMessageId: { $in: batchMids } })
								.select("sourceMessageId")
								.lean(),
						]);
						processedBatch.forEach((p: any) => {
							if (p.messageId) knownIds.add(p.messageId);
						});
						enquiriesBatch.forEach((e: any) => {
							if (e.sourceMessageId) knownIds.add(e.sourceMessageId);
						});
					}

					for (const { seq, mid } of seqMids) {
						const resolvedMid = mid || `synthetic:seq:${seq}`;
						if (knownIds.has(resolvedMid)) {
							skippedKnown++;
						} else {
							newMsgNums.push(seq);
						}
					}

				} catch (envErr: any) {
					// If envelope fetch fails for a batch, fall back to including all of them
					console.warn(
						`⚠️ [InboxService] Envelope fetch failed for batch, will download all: ${envErr?.message}`,
					);
					newMsgNums.push(...batch);
				}
			}

			const uniqueNewNums = [...new Set(newMsgNums)];
			console.log(
				`[InboxService] After envelope dedup: ${uniqueNewNums.length} new message(s) to download (skipped ${skippedKnown} already known).`,
			);

			const maxMb = parseInt(process.env.IMAP_MAX_FILE_SIZE_MB || "15", 10);
			const maxAllowedBytes = maxMb * 1024 * 1024;
			const threadsMap = new Map<string, any>();
			let downloaded = 0;

			for (let i = 0; i < uniqueNewNums.length; i++) {
				const num = uniqueNewNums[i];
				try {
					await imap.ensureConnected(user, password, mailbox);

					let sizeRes = "";
					try {
						sizeRes = await imap.sendCommand(`FETCH ${num} (RFC822.SIZE)`);
					} catch (szErr) {
						await imap.ensureConnected(user, password, mailbox);
						sizeRes = await imap.sendCommand(`FETCH ${num} (RFC822.SIZE)`).catch(() => "");
					}

					const sizeMatch = sizeRes.match(/RFC822\.SIZE\s+(\d+)/i);
					const messageSizeBytes = sizeMatch ? parseInt(sizeMatch[1], 10) : 0;

					let parsed: ParsedEmail | null = null;

					if (messageSizeBytes > maxAllowedBytes) {
						const sizeMb = (messageSizeBytes / (1024 * 1024)).toFixed(1);
						console.warn(
							`⚠️ [InboxService] Message ${num} (${i + 1}/${uniqueNewNums.length}) size (${sizeMb} MB) exceeds ${maxMb} MB limit. Fetching header only (omitting large attachments)...`,
						);
						try {
							await imap.ensureConnected(user, password, mailbox);
							const rawFetch = await imap.sendCommand(
								`FETCH ${num} (BODY.PEEK[HEADER])`,
							);
							parsed = parseMimeMessage(
								extractMimePayload(rawFetch).mime || rawFetch,
							);
							if (parsed) {
								parsed.attachments = [];
								const note = `[RFQ Email Received from ${parsed.fromEmail || parsed.fromName || "Email Sender"}]\nSubject: ${parsed.subject || "(no subject)"}\n\n⚠️ [System Note: Attachments were not auto-downloaded because the total email size (${sizeMb} MB) exceeded the ${maxMb} MB limit. You can manually upload attachment files to this RFQ.]`;
								parsed.body = note;
							}
						} catch (lightErr: any) {
							console.error(
								`❌ [InboxService] Error fetching header content for message ${num}:`,
								lightErr?.message || lightErr,
							);
						}
					} else {
						console.log(
							`[InboxService] Downloading message ${num} (${i + 1}/${uniqueNewNums.length}) [${messageSizeBytes ? (messageSizeBytes / 1024).toFixed(0) + "KB" : "size unknown"}]...`,
						);

						let mime: string;
						try {
							mime = await imap.fetchMimeMessage(num);
						} catch (fetchErr: any) {
							// A short read used to be stored as the email body verbatim, which is
							// how "* 183 FETCH (BODY[] {0" reached the RFQ screen. Refuse it and
							// re-fetch on a clean connection instead.
							console.warn(
								`⚠️ [InboxService] Message ${num} fetch incomplete (${fetchErr?.message}). Reconnecting and retrying once...`,
							);
							await imap.ensureConnected(user, password, mailbox);
							mime = await imap.fetchMimeMessage(num);
						}

						parsed = parseMimeMessage(mime);
						if (
							!parsed.body.trim() &&
							!parsed.subject.trim() &&
							!parsed.messageId
						) {
							console.warn(
								`⚠️ [InboxService] Message ${num} parsed to an empty subject and body. Skipping instead of filing a blank RFQ.`,
							);
							parsed = null;
						}
					}

					if (parsed) {
						downloaded++;
						const res = await this._processSingleEmail(parsed, knownIds, threadsMap, ignore);
						if (res.created) created++;
						if (res.threaded) threaded++;
						if (res.skippedNoise) skippedNoise++;

						parsed.attachments = [];
						parsed = null;
					}
				} catch (e: any) {
					console.error(
						`❌ [InboxService] Error fetching IMAP message ${num}:`,
						e?.message || e,
					);
				}
			}

			this.lastIngestStats = {
				mailbox,
				includeRead: includeRead(),
				matched: candidateNums.length,
				downloaded,
				skippedKnown,
				skippedNoise,
				created,
				threaded,
				lastRunAt: new Date().toISOString(),
			};

			console.log("[InboxService] Ingest completed:", this.lastIngestStats);
			return created;
		} catch (err: any) {
			console.error(
				"❌ [InboxService] IMAP Connection / Command Error:",
				err?.stack || err?.message || err,
			);
			this.lastIngestStats = {
				...this.lastIngestStats,
				mailbox,
				includeRead: includeRead(),
				error: err?.message || String(err),
				lastRunAt: new Date().toISOString(),
			};
			imap.close();
			return 0;
		} finally {
			this._isIngesting = false;
			imap.close();
		}
	}

	private static async _processSingleEmail(
		m: ParsedEmail,
		knownIds: Set<string>,
		threadsMap: Map<string, any>,
		ignore: string[],
	): Promise<{ created: boolean; threaded: boolean; skippedNoise: boolean }> {
		const mid = m.messageId;
		if (mid && knownIds.has(mid)) {
			return { created: false, threaded: false, skippedNoise: false };
		}

		if ((m.subject || "").startsWith(LABEL_REMINDER_SUBJECT)) {
			return { created: false, threaded: false, skippedNoise: true };
		}

		if (isNoise(m.fromEmail, m.subject, m.body, ignore)) {
			return { created: false, threaded: false, skippedNoise: true };
		}

		const [finalSub, finalName, finalEmail] = resolveSender(
			m.subject,
			m.fromName,
			m.fromEmail,
			m.body,
		);

		const cleanSub = (finalSub || m.subject || "")
			.replace(/^\s*(re|fwd|fw|\[fwd\])\s*:\s*/gi, "")
			.replace(/^\s*(re|fwd|fw|\[fwd\])\s*:\s*/gi, "")
			.trim()
			.toLowerCase();

		let root = mid;
		if (m.references) {
			const refs = m.references.match(/<[^>]+>/g);
			if (refs && refs[0]) root = refs[0];
		} else if (m.inReplyTo) {
			const inR = m.inReplyTo.match(/<[^>]+>/g);
			if (inR && inR[0]) root = inR[0];
		}

		let existingTarget: any = null;
		if (root && threadsMap.has(root)) {
			existingTarget = threadsMap.get(root);
		}
		if (!existingTarget && cleanSub && threadsMap.has(cleanSub)) {
			existingTarget = threadsMap.get(cleanSub);
		}

		if (!existingTarget && root) {
			existingTarget = await Enquiry.findOne({
				$or: [
					{ threadId: root },
					{ sourceMessageId: root },
					...(m.inReplyTo ? [{ sourceMessageId: m.inReplyTo.trim() }] : []),
				],
			});
		}

		const tenderRef = extractTenderRef(`${m.subject}\n${m.body}`);
		if (!existingTarget) {
			const recentEnquiries: any[] = await Enquiry.find()
				.sort({ _id: -1 })
				.limit(250)
				.lean();

			existingTarget = recentEnquiries.find((e) => {
				if (tenderRef && tenderRef.length >= 5) {
					const eTenderRef = extractTenderRef(
						`${e.itemDescription}\n${e.remarks || ""}\n${e.emailBody || ""}`,
					);
					if (eTenderRef && eTenderRef === tenderRef) {
						return true;
					}
				}

				const existingCleanSub = (e.itemDescription || "")
					.replace(/^\s*(re|fwd|fw|\[fwd\])\s*:\s*/gi, "")
					.replace(/^\s*(re|fwd|fw|\[fwd\])\s*:\s*/gi, "")
					.trim()
					.toLowerCase();

				if (!existingCleanSub) return false;

				const subMatches =
					existingCleanSub === cleanSub ||
					(cleanSub.length >= 8 && existingCleanSub.includes(cleanSub)) ||
					(existingCleanSub.length >= 8 &&
						cleanSub.includes(existingCleanSub));

				if (!subMatches) return false;

				const emailMatches =
					!finalEmail ||
					!e.email ||
					e.email.toLowerCase() === finalEmail.toLowerCase() ||
					e.email.toLowerCase() === m.fromEmail.toLowerCase() ||
					existingCleanSub === cleanSub;

				return emailMatches;
			});
		}

		if (existingTarget) {
			let newBody = existingTarget.emailBody || "";
			if (!newBody) {
				newBody = m.body;
			} else if (
				m.body &&
				!newBody.includes(m.body.substring(0, Math.min(m.body.length, 80)))
			) {
				// Detect if the existing body is HTML so we use a styled HTML separator
				const existingIsHtml = /<html|<body|<div|<p|<table/i.test(newBody);
				const newIsHtml = /<html|<body|<div|<p|<table/i.test(m.body);
				if (existingIsHtml) {
					const fromLabel = m.fromName || m.fromEmail || "Unknown";
					const dateLabel = m.date || "Received";
					const newBodyContent = newIsHtml
						? m.body
						: `<pre style="white-space:pre-wrap;font-family:inherit">${m.body}</pre>`;
					const separator = `<hr style="border:0;border-top:2px dashed #94a3b8;margin:20px 0"><div style="font-size:11px;color:#64748b;margin-bottom:8px">📧 Thread Update — ${dateLabel} — from <strong>${fromLabel}</strong></div>`;
					newBody = `${newBody}\n${separator}\n${newBodyContent}`;
				} else {
					newBody = `${newBody}\n\n--- Thread Update (${m.date || "Received"}) from ${m.fromName || m.fromEmail} ---\n\n${m.body}`;
				}
			}

			await Enquiry.findByIdAndUpdate(existingTarget._id, {
				emailBody: newBody,
				dateReceived: existingTarget.dateReceived || m.date,
				receivedOn: existingTarget.receivedOn || existingTarget.dateReceived || m.date,
			});

			for (const att of m.attachments) {
				try {
					const existingAtt = await Attachment.findOne({
						enquiryId: existingTarget._id,
						filename: att.filename,
						size: att.data.length,
					});
					if (existingAtt) continue;

					const relObjectKey = `enquiries/${existingTarget._id}/${att.filename}`;

					const createdAtt: any = await Attachment.create({
						enquiryId: existingTarget._id,
						filename: att.filename,
						contentType: att.contentType,
						size: att.data.length,
						objectKey: relObjectKey,
						kind: "email",
						uploadedBy: m.fromEmail || "Email",
						data: att.data,
					});

					mirrorAttachmentToDrive(
						existingTarget._id.toString(),
						att.filename,
						att.contentType,
						att.data,
						"email",
					)
						.then((res) => {
							// Bytes are safe in Drive now: keep a pointer, drop the Mongo copy.
							if (res?.success && res.driveFileId) {
								Attachment.findByIdAndUpdate(createdAtt._id, {
									$set: { driveFileId: res.driveFileId },
									$unset: { data: "" },
								}).catch(() => { });
							}
						})
						.catch(() => { });
				} catch (e) { }
			}

			if (mid) {
				await ProcessedMessage.findOneAndUpdate(
					{ messageId: mid },
					{ messageId: mid },
					{ upsert: true },
				).catch(() => { });
				knownIds.add(mid);
			}
			threadsMap.set(root || mid, existingTarget);
			if (cleanSub) threadsMap.set(cleanSub, existingTarget);
			return { created: false, threaded: true, skippedNoise: false };
		}

		if (isInternalAddr(finalEmail) && isInternalAddr(m.fromEmail)) {
			const hasAttachments = m.attachments && m.attachments.length > 0;
			const isCurated = curatedMailbox();
			const matchesRfq = isRfq(m.subject, m.body);

			if (!hasAttachments && !isCurated && !matchesRfq) {
				if (mid) {
					await ProcessedMessage.findOneAndUpdate(
						{ messageId: mid },
						{ messageId: mid },
						{ upsert: true },
					).catch(() => { });
					knownIds.add(mid);
				}
				return { created: false, threaded: false, skippedNoise: true };
			}
		}

		const { companyName, contactPerson, mobile } = extractCustomerDetailsFromBody(
			m.body,
			finalEmail,
			finalName,
		);

		const dateReceived = m.date || new Date().toISOString().split("T")[0];

		// Atomic Concurrency & Content Deduplication Safeguard
		if (mid) {
			const existingByMsgId: any = await Enquiry.findOne({ sourceMessageId: mid }).lean();
			if (existingByMsgId) {
				console.log(`⚠️ [InboxService] Message ${mid} already created as ${existingByMsgId.rfqId}. Skipping duplicate creation.`);
				knownIds.add(mid);
				return { created: false, threaded: true, skippedNoise: false };
			}
		}

		const exactDuplicate: any = await Enquiry.findOne({
			email: finalEmail || "NO_EMAIL",
			itemDescription: finalSub || "(no subject)",
			dateReceived: dateReceived,
		}).lean();

		if (exactDuplicate) {
			console.log(`⚠️ [InboxService] Exact duplicate enquiry already exists for ${finalEmail} ("${finalSub}"). Linking to ${exactDuplicate.rfqId}.`);
			if (mid) knownIds.add(mid);
			return { created: false, threaded: true, skippedNoise: false };
		}

		const year = new Date().getFullYear().toString();
		const counter: any = await RfqCounter.findOneAndUpdate(
			{ year },
			{ $inc: { lastSeq: 1 } },
			{ upsert: true, new: true },
		);
		const seqStr = String(counter.lastSeq).padStart(3, "0");
		const rfqId = `ENC/RFQ/${year}/${seqStr}`;

		const newEnquiry: any = await Enquiry.create({
			rfqId,
			dateReceived,
			receivedOn: dateReceived,
			companyName: companyName,
			contactPerson: contactPerson,
			mobile: mobile,
			email: isInternalAddr(finalEmail) ? "" : finalEmail,
			itemDescription: finalSub || "(no subject)",
			status: "Open",
			sourceMessageId: mid,
			threadId: root || mid,
			emailBody: m.body,
			followupRemarks: "Received by email to the RFQ inbox.",
		});

		for (const att of m.attachments) {
			try {
				const existingAtt = await Attachment.findOne({
					enquiryId: newEnquiry._id,
					filename: att.filename,
					size: att.data.length,
				});
				if (existingAtt) continue;

				const relObjectKey = `enquiries/${newEnquiry._id}/${att.filename}`;

				const createdAtt: any = await Attachment.create({
					enquiryId: newEnquiry._id,
					filename: att.filename,
					contentType: att.contentType,
					size: att.data.length,
					objectKey: relObjectKey,
					kind: "email",
					uploadedBy: "Email",
					data: att.data,
				});

				mirrorAttachmentToDrive(
					newEnquiry._id.toString(),
					att.filename,
					att.contentType,
					att.data,
					"email",
				)
					.then((res) => {
						// Bytes are safe in Drive now: keep a pointer, drop the Mongo copy.
						if (res?.success && res.driveFileId) {
							Attachment.findByIdAndUpdate(createdAtt._id, {
								$set: { driveFileId: res.driveFileId },
								$unset: { data: "" },
							}).catch(() => { });
						}
					})
					.catch(() => { });
			} catch (e) { }
		}

		if (mid) {
			await ProcessedMessage.findOneAndUpdate(
				{ messageId: mid },
				{ messageId: mid },
				{ upsert: true },
			).catch(() => { });
			knownIds.add(mid);
		}

		threadsMap.set(root || mid, newEnquiry);
		if (cleanSub) threadsMap.set(cleanSub, newEnquiry);
		return { created: true, threaded: false, skippedNoise: false };
	}
}
