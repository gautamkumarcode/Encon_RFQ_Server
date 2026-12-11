import crypto from "crypto";
import { Response } from "express";
import mongoose from "mongoose";
import pdfParse from "pdf-parse";
import * as XLSX from "xlsx";
import { AuthenticatedRequest } from "../middleware/authMiddleware";
import { diffEnquiryFields } from "../utils/activityDiff";
import { ActivityLog } from "../models/ActivityLog";
import { AssigneeEmail, RfqCounter } from "../models/AssigneeEmail";
import { Attachment } from "../models/Attachment";
import { Enquiry } from "../models/Enquiry";
import { Notification } from "../models/Notification";
import { RolePermission } from "../models/Permission";
import { Role } from "../models/Role";
import { User } from "../models/User";
import {
	sendAssignmentEmail,
	sendClientPostOfferFollowupEmail,
	sendCostingApprovedEmail,
	sendRfqReviewRequiredEmail,
	sendTechnicalFollowupAddedEmail,
} from "../services/emailService";
import {
	deleteFileFromDrive,
	downloadFileFromDrive,
	ensureEnquiryDriveFolder,
	mirrorAttachmentToDrive,
} from "../services/gdriveService";
import { InboxService } from "../services/inboxService";
import {
	applyAssigneeIdentityChange,
	dropStaleDirectoryAlias,
	renameAssigneeLabel,
} from "../utils/assigneeIdentity";
import { logActivity } from "../utils/auditLogger";

import zlib from "zlib";

export interface ExtractedOfferMetadata {
	enquiryNo: string;
	offerNo: string;
	offerDate: string;
	clientName: string;
	projectName: string;
	rawText?: string;
}

function sanitizeOfferNo(
	offerNo: string | undefined,
	rfqId: string | undefined,
): string {
	if (!offerNo) return "";
	const trimmed = offerNo.trim();
	if (!trimmed) return "";
	if (
		rfqId &&
		(trimmed === rfqId || trimmed === rfqId.replace("/RFQ/", "/OFR/"))
	) {
		return "";
	}
	return trimmed;
}

function extractTextFromDocx(buffer: Buffer): string {
	try {
		let text = "";
		let offset = 0;
		while (offset < buffer.length - 30) {
			if (buffer.readUInt32LE(offset) === 0x04034b50) {
				const compMethod = buffer.readUInt16LE(offset + 8);
				const compSize = buffer.readUInt32LE(offset + 18);
				const nameLen = buffer.readUInt16LE(offset + 26);
				const extraLen = buffer.readUInt16LE(offset + 28);
				const fileName = buffer.toString(
					"utf-8",
					offset + 30,
					offset + 30 + nameLen,
				);
				const dataStart = offset + 30 + nameLen + extraLen;

				if (fileName.includes("word/") || fileName.includes("document.xml")) {
					const compData = buffer.subarray(dataStart, dataStart + compSize);
					try {
						let xml = "";
						if (compMethod === 8) {
							xml = zlib.inflateRawSync(compData).toString("utf-8");
						} else if (compMethod === 0) {
							xml = compData.toString("utf-8");
						}
						const matches = xml.match(/<w:t[^>]*>(.*?)<\/w:t>/gi);
						if (matches) {
							text +=
								" " +
								matches.map((t) => t.replace(/<[^>]+>/g, "").trim()).join(" ");
						}
					} catch (e) {}
				}
				offset += 30 + nameLen + extraLen + compSize;
			} else {
				offset++;
			}
		}
		return text.trim();
	} catch (err) {
		return "";
	}
}

export const extractOfferDetailsFromDoc = async (
	buffer: Buffer,
	filename: string = "",
): Promise<ExtractedOfferMetadata> => {
	let text = "";
	const lowerFn = filename.toLowerCase();

	try {
		if (lowerFn.endsWith(".pdf") || !lowerFn.includes(".")) {
			if (typeof (globalThis as any).DOMMatrix === "undefined") {
				(globalThis as any).DOMMatrix = class DOMMatrix {};
			}
			const pdfParseFunc =
				typeof pdfParse === "function" ? pdfParse : require("pdf-parse");
			const data = await pdfParseFunc(buffer);
			text = data?.text || "";
		} else if (lowerFn.endsWith(".docx") || lowerFn.endsWith(".doc")) {
			text = extractTextFromDocx(buffer);
			if (!text) {
				const utf8Text = buffer.toString("utf-8");
				const textMatches = utf8Text.match(/<w:t[^>]*>(.*?)<\/w:t>/gi);
				if (textMatches) {
					text = textMatches
						.map((t) => t.replace(/<[^>]+>/g, "").trim())
						.join(" ");
				} else {
					text = utf8Text.replace(/[^\x20-\x7E\n\r]/g, " ");
				}
			}
		} else if (
			lowerFn.endsWith(".xlsx") ||
			lowerFn.endsWith(".xls") ||
			lowerFn.endsWith(".csv")
		) {
			const workbook = XLSX.read(buffer, { type: "buffer" });
			text = workbook.SheetNames.map((sheetName) => {
				const sheet = workbook.Sheets[sheetName];
				return XLSX.utils.sheet_to_csv(sheet);
			}).join("\n");
		} else {
			text = buffer.toString("utf-8");
		}
	} catch (err) {
		console.error("Error extracting text from document:", err);
		text = buffer.toString("utf-8");
	}

	if (!text.trim()) {
		return {
			enquiryNo: "",
			offerNo: "",
			offerDate: "",
			clientName: "",
			projectName: "",
		};
	}

	const lines = text
		.split(/\r?\n/)
		.map((l: string) => l.replace(/\s+/g, " ").trim())
		.filter(Boolean);

	const fullText = lines.join(" \n");

	let enquiryNo = "";
	let offerNo = "";
	let offerDate = "";
	let clientName = "";
	let projectName = "";

	function cleanRefToken(raw: string): string {
		if (!raw) return "";
		let cleaned = raw.trim().replace(/^[:\-\s]+|[:\-\s]+$/g, "");
		cleaned = cleaned
			.split(
				/\s+(?:DT|Date|Dated|Client|Company|Subject|Sub|Dear|Kind|PP|Tel|Mobile|Email|TABLE)\b/i,
			)[0]
			.trim();
		cleaned = cleaned.split(/[\r\n\(\)]/)[0].trim();

		const codeMatch = cleaned.match(/([A-Za-z0-9./_\-]{4,})/);
		if (codeMatch && codeMatch[1]) {
			return codeMatch[1];
		}

		return cleaned.substring(0, 40);
	}

	// 1. Extraction matching Python RFQ project (enquiries.py _extract_offer_details_from_pdf)
	const patterns = [
		/(?:Enquiry|Enq(?:uiry)?|ENQ)\s*(?:No|Number|#)?\.?\s*[:\-]?\s*([A-Za-z0-9./_\-\s]+?)(?=\s+(?:DT|Date|Dated)|$|\n)/i,
		/(?:Offer|Quotation|Quote)\s*(?:No|Number|#)?\.?\s*[:\-]?\s*([A-Za-z0-9./_\-\s]+?)(?=\s+(?:DT|Date|Dated)|$|\n)/i,
		/(?:Ref(?:erence)?|Doc(?:ument)?|Order)\s*(?:No|Number|#)?\.?\s*[:\-]?\s*([A-Za-z0-9./_\-\s]+?)(?=\s+(?:DT|Date|Dated)|$|\n)/i,
		/(?:Enquiry|Offer|Ref|Doc)\s*[:\-]\s*([A-Za-z0-9./_\-]+)/i,
	];

	for (const pattern of patterns) {
		const match = fullText.match(pattern);
		if (match && match[1]) {
			let cand = cleanRefToken(match[1]);
			if (
				cand.length > 3 &&
				!["number", "details", "date"].includes(cand.toLowerCase())
			) {
				offerNo = cand;
				break;
			}
		}
	}

	// Line-by-line fallback matching Python RFQ project
	if (!offerNo) {
		for (const l of lines) {
			const match = l.match(
				/(?:Enquiry|Enq(?:uiry)?|ENQ|Offer|Quotation|Quote|Ref)\s*(?:No|Number|#)?\.?\s*[:\-]?\s*(.+)$/i,
			);
			if (!match) continue;
			let tail = cleanRefToken(match[1]);
			if (tail && tail.length > 3) {
				offerNo = tail;
				break;
			}
		}
	}

	// 2. Extract Offer Date matching Python RFQ project
	const datePatterns = [
		/\b(?:DT|Date|Dated)\.?\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/i,
		/\b(?:Date|Dated)\s*[:\-]?\s*(\d{1,2}\s+[A-Za-z]+\s+\d{2,4})\b/i,
		/\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/,
	];
	for (const dp of datePatterns) {
		const dm = fullText.match(dp);
		if (dm && dm[1]) {
			offerDate = dm[1].trim();
			break;
		}
	}

	// 3. Extract Client Name (e.g. Client: PP Rolling Mills)
	const clientPatterns = [
		/(?:Client|Customer)\s*(?:Name)?\s*[:\-]?\s*([^\n\r]+)/i,
	];
	for (const cp of clientPatterns) {
		const cm = fullText.match(cp);
		if (cm && cm[1]) {
			const candidate = cm[1].trim();
			if (
				candidate.length > 2 &&
				!candidate.toLowerCase().includes("project")
			) {
				clientName = candidate;
				break;
			}
		}
	}

	// 4. Extract Project / Equipment Name
	const projectPatterns = [
		/(?:Project\s*\/\s*Equipment|Project\s*Name)\s*[:\-]?\s*([^\n\r]+)/i,
		/(?:Equipment|Item)\s*[:\-]?\s*([^\n\r]+)/i,
	];
	for (const pp of projectPatterns) {
		const pm = fullText.match(pp);
		if (pm && pm[1]) {
			const candidate = pm[1].trim();
			if (candidate.length > 2) {
				projectName = candidate;
				break;
			}
		}
	}

	if (!enquiryNo) enquiryNo = offerNo;
	if (!offerNo) offerNo = enquiryNo;

	return {
		enquiryNo,
		offerNo,
		offerDate,
		clientName,
		projectName,
		rawText: text.substring(0, 500),
	};
};

export const findMatchingEnquiryForOffer = async (
	extracted: ExtractedOfferMetadata,
): Promise<any | null> => {
	const { enquiryNo, clientName } = extracted;

	if (enquiryNo) {
		const cleanNo = enquiryNo.replace(/\bDT\.?\s*\d+.*/i, "").trim();
		const coreNumberMatch = cleanNo.match(/\d{3,5}\.\d+|\d{3,}/);
		const coreNo = coreNumberMatch ? coreNumberMatch[0] : cleanNo;

		const matchedByNo = await Enquiry.findOne({
			$or: [
				{ rfqId: { $regex: cleanNo, $options: "i" } },
				{ rfqId: { $regex: coreNo, $options: "i" } },
				{ clientRefNo: { $regex: cleanNo, $options: "i" } },
				{ clientRefNo: { $regex: coreNo, $options: "i" } },
				{ remarks: { $regex: cleanNo, $options: "i" } },
				{ followupRemarks: { $regex: cleanNo, $options: "i" } },
			],
		});

		if (matchedByNo) return matchedByNo;
	}

	if (clientName) {
		const cleanClient = clientName.split(/\s+/)[0];
		if (cleanClient.length >= 2) {
			const matchedByClient = await Enquiry.findOne({
				companyName: { $regex: clientName, $options: "i" },
				status: { $nin: ["Closed", "Regret", "Cancelled"] },
			}).sort({ createdAt: -1 });

			if (matchedByClient) return matchedByClient;
		}
	}

	return null;
};

const CLOSED_STATUSES = new Set([
	"closed",
	"won",
	"lost",
	"cancelled",
	"rejected",
	"offer sent",
	"po received",
	"regret",
]);
const STANDARD_TAT_DAYS = 30;

const FULL_ACCESS_ROLES = new Set(["ADMIN", "CEO", "SALES_MARKETING"]);
const CAN_REVIEW_ROLES = new Set(["ADMIN", "CEO", "GM", "PRODUCTION_HEAD"]);
const CAN_EDIT_ROLES = new Set([
	"ADMIN",
	"CEO",
	"GM",
	"PRODUCTION_HEAD",
	"SALES_MARKETING",
	"TECHNICAL_PERSON",
	"TECHNICAL",
	"ENGINEER",
	"DESIGNER",
]);

export function canSeeFullRfqList(user?: any): boolean {
	if (!user) return true;
	const roleName = (user.roleName || user.role?.name || user.role || "")
		.toUpperCase()
		.trim();

	// Super Admin, Admin, CEO, and Sales & Marketing have full access to all RFQs.
	if (
		FULL_ACCESS_ROLES.has(roleName) ||
		roleName.includes("ADMIN") ||
		roleName.includes("SUPER") ||
		roleName.includes("SALES") ||
		roleName.includes("MARKETING")
	) {
		return true;
	}

	// CEO, GM, PRODUCTION_HEAD, TECHNICAL_PERSON, ENGINEERS, etc. see assigned RFQs + Under Review RFQs
	return false;
}

export function canReviewRfq(user?: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();

	if (roleName === "ADMIN" || roleName === "CEO" || roleName === "GM")
		return true;

	if (Array.isArray(user.permissions)) {
		const perms = user.permissions;
		if (
			perms.includes("RFQ_REVIEW:READ") ||
			perms.includes("RFQ_REVIEW:WRITE") ||
			perms.includes("RFQ_REVIEW:MANAGE") ||
			perms.includes("RFQ_REVIEW:APPROVE") ||
			perms.includes("RFQ_MGMT:WRITE") ||
			perms.includes("RFQ_MGMT:MANAGE") ||
			perms.includes("RFQ:REVIEW") ||
			perms.includes("RFQ:VERIFY") ||
			perms.includes("RFQ:APPROVE")
		) {
			return true;
		}
	}

	if (
		CAN_REVIEW_ROLES.has(roleName) ||
		roleName.includes("TECH") ||
		roleName.includes("DESIGN") ||
		roleName.includes("REVIEW") ||
		roleName.includes("APPROV") ||
		roleName.includes("VERIF")
	) {
		return true;
	}

	return false;
}

export function canFinalApproveRfq(user?: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();
	if (roleName === "ADMIN" || roleName === "CEO" || roleName === "GM")
		return true;

	if (Array.isArray(user.permissions)) {
		const perms = user.permissions;
		if (
			perms.includes("RFQ_APPROVAL:WRITE") ||
			perms.includes("RFQ_APPROVAL:MANAGE") ||
			perms.includes("RFQ_APPROVAL:APPROVE") ||
			perms.includes("RFQ_MGMT:MANAGE") ||
			perms.includes("RFQ:FINAL_APPROVE")
		) {
			return true;
		}
	}
	return false;
}

export function canEditRfq(user?: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();

	if (roleName === "ADMIN" || roleName === "CEO" || roleName === "GM")
		return true;

	if (Array.isArray(user.permissions)) {
		const perms = user.permissions;
		if (
			perms.includes("RFQ_COSTING:WRITE") ||
			perms.includes("RFQ_COSTING:MANAGE") ||
			perms.includes("RFQ_MGMT:WRITE") ||
			perms.includes("RFQ_MGMT:MANAGE") ||
			perms.includes("RFQ:WRITE") ||
			perms.includes("RFQ:EDIT")
		) {
			return true;
		}
	}

	if (
		CAN_EDIT_ROLES.has(roleName) ||
		roleName.includes("SALES") ||
		roleName.includes("MARKETING") ||
		roleName.includes("TECH") ||
		roleName.includes("ENG") ||
		roleName.includes("DESIGN")
	) {
		return true;
	}

	return false;
}

async function getAuthenticatedUserInfo(req: AuthenticatedRequest) {
	if (!req.user?.userId) return null;
	const dbUser: any = await User.findById(req.user.userId).populate("roleId");
	if (!dbUser) return null;

	let permissions: string[] = [];
	if (dbUser.roleId?._id) {
		const rolePerms = await RolePermission.find({
			roleId: dbUser.roleId._id,
		}).populate("permissionId");
		permissions = rolePerms
			.filter((rp: any) => rp.permissionId)
			.map((rp: any) => `${rp.permissionId.module}:${rp.permissionId.action}`);
	}

	return {
		id: dbUser._id.toString(),
		name: dbUser.name,
		email: dbUser.email,
		roleName: dbUser.roleId?.name || "USER",
		permissions,
	};
}

export function getUserRfqScopeWhere(userInfo?: any): any {
	if (!userInfo || canSeeFullRfqList(userInfo)) {
		return {};
	}

	const nameStr = (userInfo.name || "").trim();
	const emailStr = (userInfo.email || "").trim();
	// Accept either shape: callers pass the hydrated userInfo ({ id }) or fall back
	// to the JWT principal ({ userId }).
	const selfId = String(userInfo.id || userInfo.userId || "");

	const userNameRegex = nameStr
		? new RegExp(`^${nameStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
		: null;
	const userEmailRegex = emailStr
		? new RegExp(`^${emailStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
		: null;

	const assigneeOrConditions: any[] = [];
	// The User link is the authoritative identity. Matching on it first is what
	// keeps a renamed user's own list intact: the stored assignee string can still
	// carry their old name, and a name-only match would silently return nothing.
	if (selfId && mongoose.Types.ObjectId.isValid(selfId)) {
		assigneeOrConditions.push(
			{ assignedToId: selfId },
			{ technicalId: selfId },
			{ salesResponsibilityId: selfId },
		);
	}
	if (userNameRegex) {
		assigneeOrConditions.push(
			{ assignedTo: userNameRegex },
			{ salesResponsibility: userNameRegex },
			{ technical: userNameRegex },
		);
	}
	if (userEmailRegex) {
		assigneeOrConditions.push(
			{ assignedTo: userEmailRegex },
			{ salesResponsibility: userEmailRegex },
			{ technical: userEmailRegex },
		);
	}

	// For CEO, GM, PRODUCTION_HEAD, and Reviewer roles: also include RFQs that are currently "Under review"
	const roleName = (
		userInfo.roleName ||
		userInfo.role?.name ||
		userInfo.role ||
		""
	)
		.toUpperCase()
		.trim();

	const isReviewerRole =
		roleName === "CEO" ||
		roleName === "GM" ||
		roleName === "PRODUCTION_HEAD" ||
		roleName.includes("MANAGER") ||
		roleName.includes("HEAD") ||
		roleName.includes("PRODUCT") ||
		canReviewRfq(userInfo);

	if (isReviewerRole) {
		assigneeOrConditions.push({
			status: { $regex: "^Under review$", $options: "i" },
		});
	}

	return assigneeOrConditions.length > 0
		? { $or: assigneeOrConditions }
		: { _id: null };
}

export function isAdmin(user: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();

	if (roleName === "ADMIN" || roleName === "CEO" || roleName === "GM")
		return true;

	if (Array.isArray(user.permissions)) {
		const perms = user.permissions;
		if (
			perms.includes("RFQ_MGMT:DELETE") ||
			perms.includes("RFQ_MGMT:MANAGE") ||
			perms.includes("RFQ:DELETE") ||
			perms.includes("USER_MGMT:MANAGE")
		) {
			return true;
		}
	}

	if (
		roleName === "PRODUCTION_HEAD" ||
		roleName === "SALES" ||
		roleName.includes("SALES") ||
		roleName.includes("MARKETING") ||
		roleName.includes("SELLER")
	) {
		return true;
	}

	return false;
}

export function canChangeStatus(user: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();
	if (
		roleName === "ADMIN" ||
		roleName === "CEO" ||
		roleName === "GM" ||
		roleName === "PRODUCTION_HEAD" ||
		roleName === "SALES_MARKETING"
	)
		return true;
	if (
		Array.isArray(user.permissions) &&
		(user.permissions.includes("RFQ:CHANGE_STATUS") ||
			user.permissions.includes("RFQ:WRITE"))
	)
		return true;
	return false;
}

export function canChangeAssignment(user: any): boolean {
	if (!user) return true;
	const roleName = (
		user.roleName ||
		user.role?.name ||
		user.role ||
		""
	).toUpperCase();
	if (
		roleName === "ADMIN" ||
		roleName === "CEO" ||
		roleName === "GM" ||
		roleName === "PRODUCTION_HEAD" ||
		roleName === "SALES_MARKETING" ||
		roleName.includes("ADMIN") ||
		roleName.includes("SALES") ||
		roleName.includes("MARKETING")
	) {
		return true;
	}
	return false;
}

function getTodayIso(): string {
	return new Date().toISOString().split("T")[0];
}

function parseIsoDate(val?: string): string {
	if (!val) return "";
	const trimmed = val.trim();
	const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
	if (isoMatch) return isoMatch[1];

	const d = new Date(trimmed);
	if (!isNaN(d.getTime())) {
		return d.toISOString().split("T")[0];
	}
	return "";
}

function isClosed(status?: string): boolean {
	return CLOSED_STATUSES.has((status || "").toLowerCase());
}

function calculateDaysOpen(
	receivedOn?: string,
	status?: string,
	assignedDate?: string,
): number | null {
	if (isClosed(status)) return null;
	const baseDateStr = parseIsoDate(assignedDate) || parseIsoDate(receivedOn);
	if (!baseDateStr) return null;

	const start = new Date(baseDateStr).getTime();
	const now = new Date(getTodayIso()).getTime();
	const diffDays = Math.floor((now - start) / (1000 * 60 * 60 * 24));
	return Math.max(diffDays, 0);
}

function calculateAgeClass(daysOpen: number | null): string {
	if (daysOpen === null) return "";
	if (daysOpen >= 30) return "age-red";
	if (daysOpen >= 14) return "age-amber";
	return "age-green";
}

function getTatValue(tatStr?: string): number {
	if (!tatStr) return STANDARD_TAT_DAYS;
	const num = parseInt(tatStr, 10);
	return isNaN(num) || num < 0 ? STANDARD_TAT_DAYS : num;
}

function calculateTentativeOfferDate(
	assignedDate?: string,
	dateReceived?: string,
	tatStr?: string,
): string | null {
	const baseDateIso = parseIsoDate(assignedDate) || parseIsoDate(dateReceived);
	if (!baseDateIso) return null;

	const tatDays = getTatValue(tatStr);
	const base = new Date(baseDateIso);
	base.setDate(base.getDate() + tatDays);
	return base.toISOString().split("T")[0];
}

function isFollowupDue(
	assignedDate?: string,
	dateReceived?: string,
	tatStr?: string,
	status?: string,
): boolean {
	if (isClosed(status)) return false;
	const tod = calculateTentativeOfferDate(assignedDate, dateReceived, tatStr);
	if (!tod) return false;
	return tod <= getTodayIso();
}

/** Generate monotonic RFQ ID e.g. ENC/RFQ/2026/001 */
async function generateNextRfqId(): Promise<string> {
	const year = new Date().getFullYear().toString();
	const counter: any = await RfqCounter.findOneAndUpdate(
		{ year },
		{ $inc: { lastSeq: 1 } },
		{ upsert: true, new: true },
	);
	const seqStr = String(counter.lastSeq).padStart(3, "0");
	return `ENC/RFQ/${year}/${seqStr}`;
}

export const getEnquiries = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const {
			status,
			assignedTo,
			search,
			due,
			overdue,
			mapped,
			tab,
			sort = "_id",
			dir = "desc",
		} = req.query;

		const userInfo = await getAuthenticatedUserInfo(req);
		const isFullAccess = canSeeFullRfqList(userInfo || req.user);

		const where: any = {};
		const tabName = String(tab || "").toLowerCase();

		// 1. Status / Tab filtering
		if (
			status &&
			status !== "all" &&
			status !== "All Statuses" &&
			status !== "All"
		) {
			const s = String(status).trim();
			where.status = { $regex: `^${s}$`, $options: "i" };
		} else if (tabName === "incomplete") {
			where.status = { $regex: "^Incomplete$", $options: "i" };
		} else if (tabName === "review") {
			where.status = {
				$regex: "^(Under review|Verified|Approved|Offer Sent|PO Received)$",
				$options: "i",
			};
		} else if (tabName === "approved") {
			where.status = { $regex: "^Approved$", $options: "i" };
		} else if (tabName === "offersent") {
			where.status = { $regex: "^Offer Sent$", $options: "i" };
		} else if (tabName === "active") {
			where.status = { $nin: ["Closed", "REGRET", "closed", "regret"] };
		}

		// 2. Assignee filtering
		if (assignedTo && assignedTo !== "all" && assignedTo !== "All") {
			if (assignedTo === "Unassigned") {
				where.assignedTo = "";
			} else if (mongoose.Types.ObjectId.isValid(String(assignedTo))) {
				const selectedUser: any = await User.findById(assignedTo)
					.select("name email")
					.lean();
				const legacyNames: any[] = selectedUser?.email
					? await AssigneeEmail.find({ email: selectedUser.email })
							.select("name")
							.lean()
					: [];
				const assignmentNames = [
					selectedUser?.name,
					selectedUser?.email,
					...legacyNames.map((entry) => entry.name),
				].filter(Boolean);
				where.$and = [
					...(where.$and || []),
					{
						$or: [
							{ assignedToId: assignedTo },
							...assignmentNames.map((name) => ({
								assignedTo: {
									$regex: `^${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
									$options: "i",
								},
							})),
						],
					},
				];
			} else {
				where.assignedTo = String(assignedTo);
			}
		}

		// 3. Search query filtering
		if (search) {
			const q = String(search).trim();
			if (q) {
				where.$or = [
					{ rfqId: { $regex: q, $options: "i" } },
					{ companyName: { $regex: q, $options: "i" } },
					{ itemDescription: { $regex: q, $options: "i" } },
					{ contactPerson: { $regex: q, $options: "i" } },
					{ email: { $regex: q, $options: "i" } },
					{ offerNo: { $regex: q, $options: "i" } },
				];
			}
		}

		// 4. User role scoping (Admin & Sales see all; others see assigned + under review/approval if reviewer/approver)
		if (!isFullAccess && userInfo) {
			const scopeWhere = getUserRfqScopeWhere(userInfo);
			if (scopeWhere.$or) {
				if (where.$or) {
					where.$and = [{ $or: where.$or }, { $or: scopeWhere.$or }];
					delete where.$or;
				} else {
					where.$or = scopeWhere.$or;
				}
			}
		}

		// 5. Fetch all matching documents for exact in-memory computations & pagination
		const rawEnquiries: any[] = await Enquiry.find(where)
			.select("-emailBody")
			.sort({ _id: dir === "asc" ? 1 : -1 })
			.lean();

		let enriched = rawEnquiries.map((e) => {
			const daysOpen = calculateDaysOpen(
				e.receivedOn || e.dateReceived,
				e.status,
				e.assignedDate,
			);
			const ageClass = calculateAgeClass(daysOpen);
			const tentativeOfferDate = calculateTentativeOfferDate(
				e.assignedDate,
				e.dateReceived,
				e.tat,
			);
			const followupDue = isFollowupDue(
				e.assignedDate,
				e.dateReceived,
				e.tat,
				e.status,
			);
			const isOverdue =
				!isClosed(e.status) && (daysOpen || 0) >= getTatValue(e.tat);
			const cleanOfferNo = sanitizeOfferNo(e.offerNo, e.rfqId);

			return {
				...e,
				id: e._id.toString(),
				offerNo: cleanOfferNo,
				daysOpen,
				ageClass,
				tentativeOfferDate,
				followupDue,
				isOverdue,
				tatDays: getTatValue(e.tat),
				isMappedToOffer: Boolean(cleanOfferNo),
			};
		});

		// 6. Secondary memory filters (due, overdue, mapped, unmapped tab)
		if (due === "true" || tabName === "due") {
			enriched = enriched.filter((e) => e.followupDue);
		}
		if (overdue === "true" || tabName === "overdue") {
			enriched = enriched.filter((e) => e.isOverdue);
		}
		if (mapped === "true") {
			enriched = enriched.filter((e) => e.isMappedToOffer);
		} else if (mapped === "false" || tabName === "unmapped") {
			enriched = enriched.filter((e) => !e.isMappedToOffer);
		}

		// 7. Calculate Pagination & Slice Array
		const pageNum = Math.max(
			1,
			parseInt(String(req.query.page || "1"), 10) || 1,
		);
		const limitNum = Math.min(
			100,
			Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10),
		);

		const totalMatching = enriched.length;
		const totalPages = Math.max(1, Math.ceil(totalMatching / limitNum));
		const clampedPage = Math.min(pageNum, totalPages);

		const pageItems = enriched.slice(
			(clampedPage - 1) * limitNum,
			clampedPage * limitNum,
		);

		const pagination = {
			page: clampedPage,
			limit: limitNum,
			total: totalMatching,
			totalPages,
			hasNextPage: clampedPage < totalPages,
			hasPrevPage: clampedPage > 1,
		};

		// 8. Stats Calculation across all scope
		const baseStatsWhere: any = {};
		if (!isFullAccess && userInfo) {
			const scopeWhere = getUserRfqScopeWhere(userInfo);
			if (scopeWhere.$or) {
				baseStatsWhere.$or = scopeWhere.$or;
			}
		}

		const allRawEnquiries: any[] = await Enquiry.find(baseStatsWhere)
			.select(
				"status assignedTo dateReceived receivedOn assignedDate tat offerNo rfqId",
			)
			.lean();

		const allEnriched = allRawEnquiries.map((e) => {
			const daysOpen = calculateDaysOpen(
				e.receivedOn || e.dateReceived,
				e.status,
				e.assignedDate,
			);
			const followupDue = isFollowupDue(
				e.assignedDate,
				e.dateReceived,
				e.tat,
				e.status,
			);
			const cleanOfferNo = sanitizeOfferNo(e.offerNo, e.rfqId);
			return {
				...e,
				daysOpen,
				followupDue,
				isMappedToOffer: Boolean(cleanOfferNo),
			};
		});

		const activeEnquiries = allEnriched.filter((e) => !isClosed(e.status));
		const overdueCount = activeEnquiries.filter(
			(e) => (e.daysOpen || 0) >= 30,
		).length;
		const dueTodayCount = allEnriched.filter((e) => e.followupDue).length;
		const approvedCount = allEnriched.filter(
			(e) => (e.status || "").toLowerCase() === "approved",
		).length;
		const offersSentCount = allEnriched.filter(
			(e) => (e.status || "").toLowerCase() === "offer sent",
		).length;
		const unmappedCount = allEnriched.filter((e) => !e.isMappedToOffer).length;

		const stats = {
			total: allEnriched.length,
			active: activeEnquiries.length,
			incompleteCount: allEnriched.filter(
				(e) => (e.status || "").toLowerCase() === "incomplete",
			).length,
			underReview: allEnriched.filter(
				(e) =>
					(e.status || "").toLowerCase() === "under review" ||
					(e.status || "").toLowerCase() === "verified",
			).length,
			approvedCount,
			approvedCosting: approvedCount,
			offerSent: offersSentCount,
			offersSent: offersSentCount,
			closed: allEnriched.filter((e) => isClosed(e.status)).length,
			overdue: overdueCount,
			overdueCount,
			dueFollowups: dueTodayCount,
			dueToday: dueTodayCount,
			mappedOffersCount: allEnriched.filter((e) => e.isMappedToOffer).length,
			pendingCount: unmappedCount,
			unmappedOffers: unmappedCount,
			byAssignee: Object.entries(
				activeEnquiries.reduce((acc: any, curr) => {
					const assignee = curr.assignedTo || "Unassigned";
					acc[assignee] = (acc[assignee] || 0) + 1;
					return acc;
				}, {}),
			).map(([name, count]) => ({ name, count })),
		};

		return res.json({
			success: true,
			pagination,
			stats,
			data: pageItems,
			isFullAccess,
			userRole: userInfo?.roleName || req.user?.role || "USER",
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const getOfferMapping = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const { show, q } = req.query;
		const userInfo = await getAuthenticatedUserInfo(req);
		const isFullAccess = canSeeFullRfqList(userInfo || req.user);

		const scopeWhere = getUserRfqScopeWhere(userInfo || req.user);
		const where: any = { ...scopeWhere };

		if (show === "quoted") {
			where.offerNo = { $ne: "" };
		} else if (show === "pending") {
			where.offerNo = "";
		}

		if (q) {
			const searchTerm = String(q).trim();
			if (searchTerm) {
				where.$or = [
					{ rfqId: { $regex: searchTerm, $options: "i" } },
					{ offerNo: { $regex: searchTerm, $options: "i" } },
					{ companyName: { $regex: searchTerm, $options: "i" } },
					{ itemDescription: { $regex: searchTerm, $options: "i" } },
				];
			}
		}

		const all: any[] = await Enquiry.find(where).sort({ _id: -1 }).lean();
		const filtered: any[] = await Enquiry.find(where)
			.select("rfqId offerNo offerDate companyName itemDescription status")
			.sort({ _id: -1 })
			.lean();

		const quoted = all.filter((e) =>
			Boolean(sanitizeOfferNo(e.offerNo, e.rfqId)),
		).length;
		const pending = all.length - quoted;

		const formattedData = filtered.map((e) => {
			const cleanOfferNo = sanitizeOfferNo(e.offerNo, e.rfqId);
			return {
				...e,
				id: e._id.toString(),
				offerNo: cleanOfferNo,
			};
		});

		return res.json({
			success: true,
			stats: {
				total: all.length,
				quoted,
				pending,
			},
			data: formattedData,
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const getAnalyticsDashboard = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const userInfo = await getAuthenticatedUserInfo(req);
		const isFullAccess = canSeeFullRfqList(userInfo || req.user);

		const userScopeWhere = getUserRfqScopeWhere(userInfo || req.user);

		const enquiries: any[] = await Enquiry.find(userScopeWhere)
			.select("-emailBody")
			.sort({ _id: -1 })
			.lean();

		const enriched = enquiries.map((e) => {
			const daysOpen = calculateDaysOpen(
				e.receivedOn || e.dateReceived,
				e.status,
				e.assignedDate,
			);
			const isOverdue =
				!isClosed(e.status) && (daysOpen || 0) >= getTatValue(e.tat);
			const followupDue = isFollowupDue(
				e.assignedDate,
				e.dateReceived,
				e.tat,
				e.status,
			);
			return { ...e, id: e._id.toString(), daysOpen, isOverdue, followupDue };
		});

		const activeEnquiries = enriched.filter((e) => !isClosed(e.status));
		const activeDaysOpen = activeEnquiries.map((e) => e.daysOpen || 0);
		const avgOpenAge =
			activeDaysOpen.length > 0
				? Math.round(
						activeDaysOpen.reduce((a, b) => a + b, 0) / activeDaysOpen.length,
					)
				: 0;

		const summary = {
			total: enquiries.length,
			open: enriched.filter((e) => (e.status || "").toLowerCase() === "open")
				.length,
			underReview: enriched.filter(
				(e) => (e.status || "").toLowerCase() === "under review",
			).length,
			offerSent: enriched.filter(
				(e) => (e.status || "").toLowerCase() === "offer sent",
			).length,
			closed: enriched.filter((e) => isClosed(e.status)).length,
			overdue: activeEnquiries.filter((e) => e.isOverdue).length,
			dueFollowups: enriched.filter((e) => e.followupDue).length,
			avgOpenAge,
		};

		const assigneeMap = new Map<
			string,
			{ active: number; overdue: number; ageSum: number }
		>();
		activeEnquiries.forEach((e) => {
			const name = e.assignedTo || "Unassigned";
			const curr = assigneeMap.get(name) || {
				active: 0,
				overdue: 0,
				ageSum: 0,
			};
			curr.active += 1;
			if (e.isOverdue) curr.overdue += 1;
			curr.ageSum += e.daysOpen || 0;
			assigneeMap.set(name, curr);
		});

		const workload = Array.from(assigneeMap.entries()).map(([name, data]) => ({
			name,
			active: data.active,
			overdue: data.overdue,
			avgAge: data.active > 0 ? Math.round(data.ageSum / data.active) : 0,
		}));

		const statusCounts: { [k: string]: number } = {};
		enquiries.forEach((e) => {
			const st = e.status || "Open";
			statusCounts[st] = (statusCounts[st] || 0) + 1;
		});

		const byStatus = Object.entries(statusCounts).map(([label, count]) => ({
			label,
			count,
			pct:
				enquiries.length > 0 ? Math.round((count / enquiries.length) * 100) : 0,
		}));

		const monthCounts: { [k: string]: number } = {};
		enquiries.forEach((e) => {
			const dateStr = parseIsoDate(e.dateReceived || e.receivedOn);
			const monthKey = dateStr ? dateStr.substring(0, 7) : "Unknown";
			monthCounts[monthKey] = (monthCounts[monthKey] || 0) + 1;
		});

		const maxMonthCount = Math.max(...Object.values(monthCounts), 1);
		const byMonth = Object.entries(monthCounts)
			.sort((a, b) => b[0].localeCompare(a[0]))
			.slice(0, 12)
			.map(([label, count]) => ({
				label,
				count,
				pct: Math.round((count / maxMonthCount) * 100),
			}));

		return res.json({
			success: true,
			summary,
			workload,
			byStatus,
			byMonth,
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const getEnquiryById = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const enquiry: any = await Enquiry.findById(id).lean();
		if (!enquiry) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const attachments: any[] = await Attachment.find({ enquiryId: id })
			.select("-data")
			.lean();

		const userInfo = await getAuthenticatedUserInfo(req);
		const isFullAccess = canSeeFullRfqList(userInfo || req.user);
		if (!isFullAccess && userInfo) {
			const userLowerName = (userInfo.name || "").toLowerCase();
			const userLowerEmail = (userInfo.email || "").toLowerCase();

			const isAssigned =
				(enquiry.assignedTo &&
					(enquiry.assignedTo.toLowerCase() === userLowerName ||
						enquiry.assignedTo.toLowerCase() === userLowerEmail)) ||
				(enquiry.salesResponsibility &&
					enquiry.salesResponsibility.toLowerCase() === userLowerName) ||
				(enquiry.technical &&
					enquiry.technical.toLowerCase() === userLowerName);

			const isReviewable =
				(canReviewRfq(userInfo) || canFinalApproveRfq(userInfo)) &&
				/^(Under review|Pending Verification|Pending Approval|Submitted for Review|In Review|Review|Verified|Approved)$/i.test(
					enquiry.status || "",
				);

			if (!isAssigned && !isReviewable) {
				return res.status(403).json({
					success: false,
					message:
						"Access Denied: You can only view assigned RFQs or RFQs under review/approval.",
				});
			}
		}

		const daysOpen = calculateDaysOpen(
			enquiry.receivedOn || enquiry.dateReceived,
			enquiry.status,
			enquiry.assignedDate,
		);
		const cleanAttachments = (attachments || []).map((att: any) => ({
			id: att._id.toString(),
			filename: att.filename,
			contentType: att.contentType,
			size: att.size,
			objectKey: att.objectKey,
			uploadedBy: att.uploadedBy,
			kind: att.kind,
			createdAt: att.createdAt,
			url: `/api/rfq/attachments/${att._id}`,
		}));

		let activityLogs: any[] = [];
		try {
			const safeId = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const safeRfqId = enquiry.rfqId
				? String(enquiry.rfqId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				: "";

			const orConditions: any[] = [
				{ details: { $regex: safeId, $options: "i" } },
			];
			if (safeRfqId) {
				orConditions.push({ details: { $regex: safeRfqId, $options: "i" } });
			}

			activityLogs = await ActivityLog.find({ $or: orConditions })
				.sort({ createdAt: -1 })
				.limit(30)
				.lean();

			// The feed used to show a bare mailbox address as the actor. Resolve
			// each log to the account it belongs to so people read names.
			const actorEmails = Array.from(
				new Set(
					activityLogs
						.map((log: any) => String(log.userEmail || "").trim())
						.filter(Boolean),
				),
			);
			const actorIds = Array.from(
				new Set(activityLogs.map((log: any) => log.userId).filter(Boolean)),
			);
			if (actorEmails.length > 0 || actorIds.length > 0) {
				const actors: any[] = await User.find({
					$or: [{ email: { $in: actorEmails } }, { _id: { $in: actorIds } }],
				})
					.select("name email")
					.lean();
				const nameByEmail = new Map(
					actors.map((a: any) => [String(a.email || "").toLowerCase(), a.name]),
				);
				const nameById = new Map(
					actors.map((a: any) => [String(a._id), a.name]),
				);
				activityLogs = activityLogs.map((log: any) => ({
					...log,
					userName:
						nameById.get(String(log.userId || "")) ||
						nameByEmail.get(String(log.userEmail || "").toLowerCase()) ||
						"",
				}));
			}
		} catch (logErr) {
			console.warn("[getEnquiryById] ActivityLog fetch warning:", logErr);
			activityLogs = [];
		}

		const cleanOfferNo = sanitizeOfferNo(enquiry.offerNo, enquiry.rfqId);

		const enriched = {
			...enquiry,
			id: enquiry._id.toString(),
			offerNo: cleanOfferNo,
			emailBody: enquiry.emailBody || "",
			attachments: cleanAttachments,
			daysOpen,
			ageClass: calculateAgeClass(daysOpen),
			tentativeOfferDate: calculateTentativeOfferDate(
				enquiry.assignedDate,
				enquiry.dateReceived,
				enquiry.tat,
			),
			followupDue: isFollowupDue(
				enquiry.assignedDate,
				enquiry.dateReceived,
				enquiry.tat,
				enquiry.status,
			),
			isMappedToOffer: Boolean(cleanOfferNo),
		};

		return res.json({ success: true, data: enriched, history: activityLogs });
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const createEnquiry = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const body = req.body;
		await normalizeAssignmentFields(body);
		let rfqId = (body.rfqId || "").trim();
		if (!rfqId) {
			rfqId = await generateNextRfqId();
		}

		const dateReceived = body.dateReceived || getTodayIso();
		const receivedOn = parseIsoDate(dateReceived) || getTodayIso();

		const enquiry: any = await Enquiry.create({
			rfqId,
			dateReceived,
			receivedOn,
			type: body.type || "Equipment",
			companyName: body.companyName || "",
			address: body.address || undefined,
			contactPerson: body.contactPerson || "",
			mobile: body.mobile || "",
			email: body.email || "",
			itemDescription: body.itemDescription || "",
			assignedTo: body.technical || body.assignedTo || "",
			assignedDate: body.technical || body.assignedTo ? getTodayIso() : "",
			tat: body.tat || "30",
			salesResponsibility: body.salesResponsibility || "",
			technical: body.technical || body.assignedTo || "",
			status: body.status || "Open",
			remarks: body.remarks || "",
			pendingRemarks: body.pendingRemarks || "",
			followupRemarks: body.followupRemarks || "",
			nextActionDate: body.nextActionDate || "",
			lastCallDate: body.lastCallDate || "",
			offerNo: body.offerNo || "",
			offerDate: body.offerDate ? parseIsoDate(body.offerDate) : "",
			doc: body.doc || "",
			costing: body.costing || "",
			timeline: body.timeline || "",
		});

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_CREATED",
			details: {
				enquiryId: enquiry._id.toString(),
				rfqId: enquiry.rfqId,
				company: enquiry.companyName,
			},
		});

		if (enquiry.assignedTo) {
			createAssignmentNotification(
				enquiry,
				enquiry.assignedTo,
				req.user?.email || "User",
			).catch(() => {});
		}
		if (enquiry.technical && enquiry.technical !== enquiry.assignedTo) {
			createAssignmentNotification(
				enquiry,
				enquiry.technical,
				req.user?.email || "User",
			).catch(() => {});
		}

		const cleanData = {
			...enquiry.toObject(),
			id: enquiry._id.toString(),
			emailBody: undefined,
		};
		return res.status(201).json({ success: true, data: cleanData });
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

async function createAssignmentNotification(
	enquiry: any,
	assigneeStr: string,
	assignerEmail: string,
) {
	if (!assigneeStr || !assigneeStr.trim()) return;

	try {
		const targetStr = assigneeStr.trim().toLowerCase();

		const allUsers: any[] = await User.find({ status: "ACTIVE" })
			.populate("roleId")
			.lean();

		let matchedUsers = allUsers.filter((u) => {
			const uName = u.name.toLowerCase();
			const uEmail = u.email.toLowerCase();
			const uRole = u.roleId?.name?.toLowerCase() || "";

			return (
				uName === targetStr ||
				uEmail === targetStr ||
				uName.includes(targetStr) ||
				targetStr.includes(uName) ||
				uEmail.includes(targetStr) ||
				targetStr.includes(uEmail) ||
				(targetStr.includes("tech") &&
					(uRole.includes("tech") || uRole.includes("design")))
			);
		});

		if (
			matchedUsers.length === 0 &&
			(targetStr.includes("tech") || targetStr.includes("assign"))
		) {
			matchedUsers = allUsers.filter((u) => {
				const uRole = u.roleId?.name?.toLowerCase() || "";
				return (
					uRole.includes("tech") ||
					uRole.includes("design") ||
					uRole.includes("engineer")
				);
			});
		}

		if (matchedUsers.length > 0) {
			for (const targetUser of matchedUsers) {
				await Notification.create({
					title: "New RFQ Assigned to You",
					message: `RFQ ${enquiry.rfqId} (${enquiry.companyName || "Enquiry"}) has been assigned to you by ${assignerEmail}.`,
					type: "SYSTEM",
					targetUserId: targetUser._id,
				});

				sendAssignmentEmail({
					toEmail: targetUser.email,
					assigneeName: targetUser.name,
					assignerEmail: assignerEmail,
					enquiry: {
						id: enquiry._id.toString(),
						rfqId: enquiry.rfqId,
						companyName: enquiry.companyName,
						itemDescription: enquiry.itemDescription,
					},
				}).catch((e) =>
					console.error("Error sending assignment email:", e.message),
				);
			}
		}
	} catch (err: any) {
		console.error("Failed to create assignment notification:", err.message);
	}
}

export const updateEnquiry = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const userInfo = await getAuthenticatedUserInfo(req);
		if (!canEditRfq(userInfo || req.user)) {
			return res.status(403).json({
				success: false,
				message: "Access Denied: You do not have permission to edit this RFQ.",
			});
		}

		const body = req.body;
		const existing: any = await Enquiry.findById(id);
		if (!existing) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const updateData: any = { ...body };
		await normalizeAssignmentFields(updateData);
		if (!canChangeAssignment(userInfo || req.user)) {
			updateData.assignedTo = existing.assignedTo;
			updateData.assignedToId = existing.assignedToId;
			updateData.technical = existing.technical;
			updateData.technicalId = existing.technicalId;
			updateData.salesResponsibility = existing.salesResponsibility;
			updateData.salesResponsibilityId = existing.salesResponsibilityId;
		}

		if (
			(body.assignedTo && body.assignedTo !== existing.assignedTo) ||
			(body.technical && body.technical !== existing.technical) ||
			(!existing.assignedDate && (body.assignedTo || body.technical))
		) {
			updateData.assignedDate = getTodayIso();
		}
		if (body.offerDate) {
			updateData.offerDate = parseIsoDate(body.offerDate);
		}

		const changedFields = diffEnquiryFields(existing.toObject(), updateData);

		const updated: any = await Enquiry.findByIdAndUpdate(id, updateData, {
			new: true,
		});

		// A save that moved nothing should not put a line in the audit feed.
		if (Object.keys(changedFields).length > 0) {
			await logActivity({
				userId: req.user?.userId,
				userEmail: req.user?.email || "SYSTEM",
				action: "RFQ_UPDATED",
				details: { enquiryId: id, rfqId: updated.rfqId, updates: changedFields },
			});
		}

		if (body.assignedTo && body.assignedTo !== existing.assignedTo) {
			createAssignmentNotification(
				updated,
				body.assignedTo,
				req.user?.email || "User",
			).catch(() => {});
		}

		return res.json({
			success: true,
			message: "Enquiry updated successfully",
			data: { ...updated.toObject(), id: updated._id.toString() },
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const sendForReview = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const updated: any = await Enquiry.findByIdAndUpdate(
			id,
			{ status: "Under review" },
			{ new: true },
		);

		await Notification.create({
			title: "Costing Sent for Review",
			message: `Costing for ${updated.companyName} (${updated.rfqId}) has been marked Under Review by ${req.user?.email || "User"}`,
			type: "SYSTEM",
		});

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_SENT_FOR_REVIEW",
			details: { enquiryId: id, rfqId: updated.rfqId },
		});

		// Trigger Review Notification Emails asynchronously
		try {
			const reviewerRoles: any[] = await Role.find({
				name: { $in: ["ADMIN", "CEO", "GM", "PRODUCTION_HEAD"] },
			}).select('_id').lean();
			const reviewerUsers: any[] = await User.find({
				roleId: { $in: reviewerRoles.map((role) => role._id) },
				status: 'ACTIVE',
			}).select('email').lean();

			const reviewerEmails = new Set<string>();
			reviewerUsers.forEach((u) => {
				if (u.email && u.email.includes("@")) {
					reviewerEmails.add(u.email.trim());
				}
			});

			if (reviewerEmails.size === 0) {
				const smtpUser = (
					process.env.SMTP_USER ||
					process.env.IMAP_USER ||
					""
				).trim();
				if (smtpUser && smtpUser.includes("@")) {
					reviewerEmails.add(smtpUser);
				}
			}

			const submitterEmail = req.user?.email || "Engineering Team Member";

			for (const email of Array.from(reviewerEmails)) {
				sendRfqReviewRequiredEmail({
					toEmail: email,
					reviewerName: "Management Reviewer",
					submitterEmail,
					enquiry: {
						id: updated._id.toString(),
						rfqId: updated.rfqId,
						companyName: updated.companyName || "Customer",
						contactPerson: updated.contactPerson,
						itemDescription: updated.itemDescription,
						technical: updated.technical || updated.assignedTo,
						salesResponsibility: updated.salesResponsibility,
						driveFolderUrl: updated.driveFolderUrl,
					},
				}).catch((e) =>
					console.error(`Error sending review email to ${email}:`, e.message),
				);
			}
		} catch (emailErr: any) {
			console.warn(
				"[sendForReview] Email notification trigger warning:",
				emailErr.message,
			);
		}

		return res.json({
			success: true,
			message: "Enquiry status updated to Under review",
			data: { ...updated.toObject(), id: updated._id.toString() },
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const verifyReview = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const userInfo = await getAuthenticatedUserInfo(req);
		if (!canReviewRfq(userInfo || req.user)) {
			return res.status(403).json({
				success: false,
				message:
					"Access Denied: You do not have permission to review & verify RFQs.",
			});
		}

		const existing: any = await Enquiry.findById(id);
		if (!existing)
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });

		const reviewerName = userInfo?.name || req.user?.email || "Reviewer";
		const remarksNote = req.body.remarks
			? ` [Verification Note: ${req.body.remarks}]`
			: "";

		const updated: any = await Enquiry.findByIdAndUpdate(
			id,
			{
				status: "Verified",
				verifiedBy: reviewerName,
				verifiedAt: getTodayIso(),
				remarks: existing.remarks
					? `${existing.remarks}${remarksNote}`
					: req.body.remarks || "",
			},
			{ new: true },
		);

		await Notification.create({
			title: "Costing Verified & Recommended",
			message: `Costing for ${updated.companyName} (${updated.rfqId}) was verified by ${reviewerName}. Awaiting Final Admin Approval.`,
			type: "SYSTEM",
		});

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_VERIFIED_REVIEW",
			details: {
				enquiryId: id,
				rfqId: updated.rfqId,
				verifiedBy: reviewerName,
			},
		});

		return res.json({
			success: true,
			message:
				"Review verified & recommended successfully. Status set to Verified.",
			data: { ...updated.toObject(), id: updated._id.toString() },
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const approveReview = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const {
			statusAction,
			remarks,
			offerNo: bodyOfferNo,
			offerDate: bodyOfferDate,
		} = req.body;
		const userInfo = await getAuthenticatedUserInfo(req);

		const existing: any = await Enquiry.findById(id);
		if (!existing)
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });

		// ── REQUEST CHANGES / REJECT ──────────────────────────────────────────
		// Any reviewer (GM, CEO, Production, Admin) can reject or request changes.
		// Status is reset back to "Open" so the sales/tech team can revise.
		if (statusAction === "REQUEST_CHANGES") {
			if (!canReviewRfq(userInfo || req.user)) {
				return res.status(403).json({
					success: false,
					message:
						"Access Denied: You do not have permission to request changes on RFQs.",
				});
			}

			const reviewerName = userInfo?.name || req.user?.email || "Reviewer";
			const remarksNote = remarks
				? ` [Changes Requested by ${reviewerName}: ${remarks}]`
				: "";

			const updated: any = await Enquiry.findByIdAndUpdate(
				id,
				{
					status: "Open",
					verifiedBy: null,
					verifiedAt: null,
					remarks: existing.remarks
						? `${existing.remarks}${remarksNote}`
						: remarks || "",
				},
				{ new: true },
			);

			await Notification.create({
				title: "Changes Requested / RFQ Rejected",
				message: `RFQ ${updated.rfqId} (${updated.companyName}) was sent back for revision by ${reviewerName}. Reason: ${remarks || "No remarks provided."}`,
				type: "SYSTEM",
			});

			await logActivity({
				userId: req.user?.userId,
				userEmail: req.user?.email || "SYSTEM",
				action: "RFQ_CHANGES_REQUESTED",
				details: {
					enquiryId: id,
					rfqId: updated.rfqId,
					requestedBy: reviewerName,
					remarks: remarks || "",
					previousStatus: existing.status,
				},
			});

			return res.json({
				success: true,
				message:
					"Changes requested successfully. Status reset to Open for revision.",
				data: { ...updated.toObject(), id: updated._id.toString() },
			});
		}

		// ── FINAL APPROVE ─────────────────────────────────────────────────────
		// Only Admin can grant final approval.
		if (!canFinalApproveRfq(userInfo || req.user)) {
			return res.status(403).json({
				success: false,
				message:
					"Access Denied: Only Admin can grant Final Approval for offer dispatch to client. Other reviewers can verify and recommend.",
			});
		}

		const finalOfferNo =
			bodyOfferNo || existing.offerNo || existing.clientRefNo || "";
		const finalOfferDate = bodyOfferDate || existing.offerDate || getTodayIso();
		const approverName = userInfo?.name || req.user?.email || "Admin";

		const updated: any = await Enquiry.findByIdAndUpdate(
			id,
			{
				status: "Approved",
				offerNo: finalOfferNo,
				offerDate: finalOfferDate,
				approvedBy: approverName,
				approvedAt: getTodayIso(),
			},
			{ new: true },
		);

		await Notification.create({
			title: "Final Costing Approved by Admin",
			message: `Costing for ${updated.companyName} (${updated.rfqId}) granted Final Approval by Admin (${approverName}). Ready for offer dispatch.`,
			type: "SYSTEM",
		});

		// Trigger Email Notification to Sales Person to dispatch offer to client
		const salesAssignee = updated.salesResponsibility || updated.assignedTo;
		let salesEmail = "";
		if (salesAssignee) {
			if (salesAssignee.includes("@")) {
				salesEmail = salesAssignee;
			} else {
				const salesUser: any = await User.findOne({
					name: { $regex: new RegExp(`^${salesAssignee.trim()}$`, "i") },
				}).lean();
				const legacyAssignee: any = await AssigneeEmail.findOne({
					name: { $regex: new RegExp(`^${salesAssignee.trim()}$`, "i") },
				}).lean();
				salesEmail = salesUser?.email || legacyAssignee?.email || "";
			}
		}

		if (salesEmail) {
			sendCostingApprovedEmail({
				toEmail: salesEmail,
				salesPersonName: salesAssignee || "Sales Lead",
				approverEmail: approverName,
				enquiry: {
					id: updated._id.toString(),
					rfqId: updated.rfqId,
					companyName: updated.companyName,
					offerNo: finalOfferNo,
					offerDate: finalOfferDate,
					itemDescription: updated.itemDescription,
					driveFolderUrl: updated.driveFolderUrl,
				},
			}).catch((err) => console.error("Error sending approval email:", err));
		}

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_APPROVED_REVIEW",
			details: {
				enquiryId: id,
				rfqId: updated.rfqId,
				offerNo: finalOfferNo,
				approvedBy: approverName,
			},
		});

		return res.json({
			success: true,
			message: "Final approval granted successfully. Status set to Approved.",
			data: { ...updated.toObject(), id: updated._id.toString() },
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const uploadAttachment = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const requestedId = req.params.id;
		if (!requestedId) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const file = req.file || (req as any).files?.[0];
		const { kind = "" } = req.body;

		if (!file || !file.buffer) {
			return res
				.status(400)
				.json({ success: false, message: "No file uploaded" });
		}

		const isOfferDoc =
			kind === "offer" ||
			kind === "offer_documents" ||
			String(kind).toLowerCase().includes("offer");

		// 1. Extract metadata ONLY if uploading an offer document
		const extracted: ExtractedOfferMetadata = isOfferDoc
			? await extractOfferDetailsFromDoc(file.buffer, file.originalname)
			: {
					enquiryNo: "",
					offerNo: "",
					offerDate: "",
					clientName: "",
					projectName: "",
				};

		// 2. Intelligent RFQ Resolution by Enquiry No / Client Name
		let targetEnquiryId = requestedId;
		let matchedEnquiry =
			isOfferDoc && (extracted.enquiryNo || extracted.offerNo)
				? await findMatchingEnquiryForOffer(extracted)
				: null;

		if (matchedEnquiry) {
			targetEnquiryId = matchedEnquiry._id.toString();
		} else {
			matchedEnquiry = await Enquiry.findById(requestedId);
		}

		const relObjectKey = `enquiries/${targetEnquiryId}/${file.originalname}`;

		// 3. Create Attachment record linked to targetEnquiryId
		const attachment: any = await Attachment.create({
			enquiryId: targetEnquiryId,
			filename: file.originalname,
			contentType: file.mimetype,
			size: file.size,
			objectKey: relObjectKey,
			kind: kind || (isOfferDoc && extracted.enquiryNo ? "offer" : ""),
			uploadedBy: req.user?.email || "User",
			data: file.buffer,
		});

		mirrorAttachmentToDrive(
			targetEnquiryId,
			file.originalname,
			file.mimetype,
			file.buffer,
			kind,
		)
			.then((res2) => {
				// Bytes are safe in Drive now: keep a pointer, drop the Mongo copy.
				if (res2?.success && res2.driveFileId) {
					Attachment.findByIdAndUpdate(attachment._id, {
						$set: { driveFileId: res2.driveFileId },
						$unset: { data: "" },
					}).catch(() => { });
				}
			})
			.catch((driveErr) => {
				console.error("Google Drive attachment mirror error:", driveErr);
			});

		// 4. Update Matched Enquiry details ONLY for offer document uploads
		if (matchedEnquiry && isOfferDoc) {
			const updateData: any = {};
			const docNo = extracted.offerNo || extracted.enquiryNo;
			if (docNo) {
				updateData.offerNo = docNo;
				updateData.clientRefNo = docNo;
			}
			if (extracted.offerDate) {
				updateData.offerDate = extracted.offerDate;
			}

			if (Object.keys(updateData).length > 0) {
				await Enquiry.findByIdAndUpdate(targetEnquiryId, updateData);
			}
		}

		const cleanAtt = {
			...attachment.toObject(),
			id: attachment._id.toString(),
			data: undefined,
		};
		return res.status(201).json({
			success: true,
			message: matchedEnquiry
				? `Document mapped to RFQ ${matchedEnquiry.rfqId} (${extracted.enquiryNo || matchedEnquiry.companyName})`
				: "Attachment uploaded successfully",
			targetEnquiryId,
			data: {
				...cleanAtt,
				url: `/api/rfq/attachments/${attachment._id}`,
			},
			extracted: {
				enquiryNo: extracted.enquiryNo,
				offerNo: extracted.offerNo,
				offerDate: extracted.offerDate,
				clientName: extracted.clientName,
				projectName: extracted.projectName,
			},
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const autoMapOfferDocApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const file = req.file || (req as any).files?.[0];
		if (!file || !file.buffer) {
			return res
				.status(400)
				.json({ success: false, message: "No offer document uploaded" });
		}

		const extracted = await extractOfferDetailsFromDoc(
			file.buffer,
			file.originalname,
		);
		const matchedEnquiry = await findMatchingEnquiryForOffer(extracted);

		if (!matchedEnquiry) {
			return res.status(404).json({
				success: false,
				message: `Could not find matching RFQ for Enquiry No: "${extracted.enquiryNo || "N/A"}" or Client: "${extracted.clientName || "N/A"}".`,
				extracted,
			});
		}

		const targetEnquiryId = matchedEnquiry._id.toString();
		const relObjectKey = `enquiries/${targetEnquiryId}/${file.originalname}`;

		const attachment: any = await Attachment.create({
			enquiryId: targetEnquiryId,
			filename: file.originalname,
			contentType: file.mimetype,
			size: file.size,
			objectKey: relObjectKey,
			kind: "offer",
			uploadedBy: req.user?.email || "User",
			data: file.buffer,
		});

		const docEnquiryNo = extracted.enquiryNo || extracted.offerNo;
		const resolvedOfferDate = extracted.offerDate || getTodayIso();

		await Enquiry.findByIdAndUpdate(targetEnquiryId, {
			offerNo: docEnquiryNo || matchedEnquiry.offerNo || matchedEnquiry.rfqId,
			offerDate: resolvedOfferDate,
			clientRefNo: docEnquiryNo || matchedEnquiry.clientRefNo,
			// Status flow is preserved manually by user; do NOT auto-change to "Offer Sent"
		});

		mirrorAttachmentToDrive(
			targetEnquiryId,
			file.originalname,
			file.mimetype,
			file.buffer,
			"offer",
		)
			.then((res2) => {
				// Bytes are safe in Drive now: keep a pointer, drop the Mongo copy.
				if (res2?.success && res2.driveFileId) {
					Attachment.findByIdAndUpdate(attachment._id, {
						$set: { driveFileId: res2.driveFileId },
						$unset: { data: "" },
					}).catch(() => { });
				}
			})
			.catch(() => { });

		return res.json({
			success: true,
			message: `Offer document successfully mapped to RFQ ${matchedEnquiry.rfqId} (${matchedEnquiry.companyName})!`,
			targetEnquiryId,
			data: {
				id: attachment._id.toString(),
				filename: attachment.filename,
				url: `/api/rfq/attachments/${attachment._id}`,
			},
			extracted,
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const deleteAttachment = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const attId = req.params.attachmentId;
		if (!attId) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid attachment ID" });
		}

		const deleted: any = await Attachment.findByIdAndDelete(attId).lean();
		if (deleted?.driveFileId) {
			deleteFileFromDrive(deleted.driveFileId).catch(() => {});
		}
		return res.json({
			success: true,
			message: "Attachment deleted successfully",
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const getAttachmentFile = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const attId = req.params.attachmentId;
		if (!attId) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid attachment ID" });
		}

		const attachment: any = await Attachment.findById(attId);
		if (!attachment) {
			return res
				.status(404)
				.json({ success: false, message: "Attachment not found" });
		}

		const sendInline = (buf: Buffer) => {
			const rawCt = String(attachment.contentType || "application/octet-stream").toLowerCase();
			const safeFilename = String(attachment.filename || "attachment").replace(/["\r\n]/g, "_");
			const isDownload = req.query.dl === "1";
			const safeInlineTypes = new Set([
				"application/pdf",
				"image/png",
				"image/jpeg",
				"image/jpg",
				"image/gif",
				"image/webp",
				"text/plain",
			]);
			const disposition = !isDownload && safeInlineTypes.has(rawCt) ? "inline" : "attachment";
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Content-Type", rawCt);
			res.setHeader(
				"Content-Disposition",
				`${disposition}; filename="${safeFilename}"`,
			);
			res.send(buf);
		};

		// Preferred: stream from Google Drive when the row only keeps a pointer.
		if (attachment.driveFileId) {
			const driveBuf = await downloadFileFromDrive(attachment.driveFileId);
			if (driveBuf && driveBuf.length > 0) {
				sendInline(driveBuf);
				return;
			}
			// Drive fetch failed - fall through to any stored bytes below.
		}

		// Legacy / fallback: bytes still stored in MongoDB.
		if (attachment.data && attachment.data.length > 0) {
			sendInline(attachment.data);
			return;
		}

		return res
			.status(404)
			.json({ success: false, message: "Attachment file content empty" });
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const inlineUpdateField = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const userInfo = await getAuthenticatedUserInfo(req);
		if (!canEditRfq(userInfo || req.user)) {
			return res.status(403).json({
				success: false,
				message: "Access Denied: You do not have permission to edit this RFQ.",
			});
		}

		const { field, value } = req.body;
		if (
			(field === "assignedTo" ||
				field === "salesResponsibility" ||
				field === "technical") &&
			!canChangeAssignment(userInfo || req.user)
		) {
			return res.status(403).json({
				success: false,
				message:
					"Access Denied: Technical Person does not have permission to change RFQ assignments.",
			});
		}

		const allowed = [
			"status",
			"assignedTo",
			"type",
			"offerNo",
			"offerDate",
			"remarks",
			"followupRemarks",
			"pendingRemarks",
		];
		if (!allowed.includes(field)) {
			return res.status(400).json({
				success: false,
				message: `Field ${field} cannot be updated inline`,
			});
		}

		const existing: any = await Enquiry.findById(id);
		if (!existing) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		if (field === "status" && value !== existing.status) {
			if (req.user && !canChangeStatus(req.user)) {
				return res.status(403).json({
					success: false,
					message: "Only authorized Status Managers can change enquiry status.",
				});
			}
		}

		const updateData: any = { [field]: value || "" };
		if (assignmentFields.some((item) => item.value === field)) {
			await normalizeAssignmentFields(updateData);
		}
		if (field === "assignedTo" && value !== existing.assignedTo) {
			updateData.assignedDate = value ? getTodayIso() : "";
		}
		if (field === "offerDate" && value) {
			updateData.offerDate = parseIsoDate(value);
		}

		if (
			(field === "remarks" ||
				field === "followupRemarks" ||
				field === "pendingRemarks") &&
			value &&
			typeof value === "string" &&
			value.trim()
		) {
			let authorName = req.user?.email || "User";
			let authorEmail = req.user?.email || "";
			if (req.user?.userId) {
				const u: any = await User.findById(req.user.userId).lean();
				if (u && u.name) {
					authorName = `${u.name} (${u.email})`;
					authorEmail = u.email;
				}
			}
			const currentFollowups = Array.isArray(existing.followups)
				? existing.followups
				: [];
			currentFollowups.push({
				type: "Remark",
				note: value.trim(),
				author: authorName,
				authorEmail: authorEmail,
				createdAt: new Date().toISOString(),
			});
			updateData.followups = currentFollowups;
		}

		const updated: any = await Enquiry.findByIdAndUpdate(id, updateData, {
			new: true,
		});
		const changerName = req.user?.email || "User";

		if (field === "status" && value !== existing.status) {
			await logActivity({
				userId: req.user?.userId,
				userEmail: changerName,
				action: "RFQ_STATUS_UPDATED",
				details: {
					enquiryId: id,
					rfqId: existing.rfqId,
					companyName: existing.companyName,
					oldStatus: existing.status,
					newStatus: value,
					updatedBy: changerName,
				},
			});
		} else if (field === "assignedTo" && value !== existing.assignedTo) {
			await logActivity({
				userId: req.user?.userId,
				userEmail: changerName,
				action: "RFQ_ASSIGNEE_CHANGED",
				details: {
					enquiryId: id,
					rfqId: existing.rfqId,
					oldAssignee: existing.assignedTo || "Unassigned",
					newAssignee: value || "Unassigned",
					updatedBy: changerName,
				},
			});
		}

		return res.json({
			success: true,
			data: { ...updated.toObject(), id: updated._id.toString() },
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const addFollowup = async (req: AuthenticatedRequest, res: Response) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const {
			type = "Followup",
			note,
			nextActionDate,
			lastCallDate,
			logDate,
			createdAt: customCreatedAt,
		} = req.body;
		if (!note || !note.trim()) {
			return res
				.status(400)
				.json({ success: false, message: "Follow-up note text is required" });
		}

		let existing: any = null;
		if (mongoose.Types.ObjectId.isValid(id)) {
			existing = await Enquiry.findById(id);
		}
		if (!existing) {
			existing = await Enquiry.findOne({ rfqId: id });
		}
		if (!existing) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		let authorName = req.user?.email || "User";
		let authorEmail = req.user?.email || "";
		if (req.user?.userId) {
			const u: any = await User.findById(req.user.userId).lean();
			if (u && u.name) {
				authorName = `${u.name} (${u.email})`;
				authorEmail = u.email;
			}
		}

		// Calculate entry date from user input (logDate / lastCallDate / customCreatedAt) or current time
		const dateSource = logDate || lastCallDate || customCreatedAt;
		let entryDate: Date;
		if (dateSource) {
			if (
				typeof dateSource === "string" &&
				/^\d{4}-\d{2}-\d{2}$/.test(dateSource.trim())
			) {
				const now = new Date();
				const [year, month, day] = dateSource.trim().split("-").map(Number);
				entryDate = new Date(
					year,
					month - 1,
					day,
					now.getHours(),
					now.getMinutes(),
					now.getSeconds(),
				);
			} else {
				entryDate = new Date(dateSource);
			}
		} else {
			entryDate = new Date();
		}
		if (isNaN(entryDate.getTime())) {
			entryDate = new Date();
		}

		const followupEntry = {
			type: type || "Followup",
			note: note.trim(),
			author: authorName,
			authorEmail: authorEmail,
			createdAt: entryDate.toISOString(),
			nextActionDate: nextActionDate || "",
		};

		if (!Array.isArray(existing.followups)) {
			existing.followups = [];
		}
		existing.followups.push(followupEntry);

		const authorDisplay =
			authorName.replace(/\s*\([^)]*\)/, "").trim() || "Team Member";
		const dateFormatted = entryDate.toLocaleDateString("en-US", {
			month: "short",
			day: "numeric",
			year: "numeric",
			hour: "2-digit",
			minute: "2-digit",
		});
		const headerStr = `[${(
			type || "Followup"
		).toUpperCase()} - ${authorDisplay} - ${dateFormatted}]`;
		const newNoteText = `${headerStr}\n${note.trim()}`;

		existing.remarks = note.trim();
		const currentFollowupStr = (existing.followupRemarks || "").trim();
		existing.followupRemarks = currentFollowupStr
			? `${newNoteText}\n\n${currentFollowupStr}`
			: newNoteText;

		if (nextActionDate) existing.nextActionDate = nextActionDate;
		if (lastCallDate || logDate || type === "Call")
			existing.lastCallDate = lastCallDate || logDate || getTodayIso();

		await existing.save();

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "User",
			action: "RFQ_FOLLOWUP_ADDED",
			details: {
				enquiryId: id,
				rfqId: existing.rfqId,
				type,
				note: note.trim(),
				author: authorName,
			},
		});

		// Trigger Email Notification to Sales Responsibility when a follow-up is logged
		try {
			const salesAssignee = existing.salesResponsibility || existing.assignedTo;
			let salesEmail = "";
			if (salesAssignee) {
				if (salesAssignee.includes("@")) {
					salesEmail = salesAssignee;
				} else {
					const salesUser: any = await User.findOne({
						name: { $regex: new RegExp(`^${salesAssignee.trim()}$`, "i") },
					}).lean();
					const legacyAssignee: any = await AssigneeEmail.findOne({
						name: { $regex: new RegExp(`^${salesAssignee.trim()}$`, "i") },
					}).lean();
					salesEmail = salesUser?.email || legacyAssignee?.email || "";
				}
			}

			if (
				salesEmail &&
				salesEmail.toLowerCase() !== authorEmail.toLowerCase()
			) {
				sendTechnicalFollowupAddedEmail({
					toSalesEmail: salesEmail,
					salesPersonName: salesAssignee || "Sales Lead",
					authorName: authorDisplay,
					authorEmail: authorEmail,
					type: type || "Followup",
					note: note.trim(),
					nextActionDate: nextActionDate || existing.nextActionDate || "",
					enquiry: {
						id: existing._id.toString(),
						rfqId: existing.rfqId,
						companyName: existing.companyName,
						itemDescription: existing.itemDescription,
					},
				}).catch((err) =>
					console.error(
						"Error sending follow-up notification to sales:",
						err.message,
					),
				);
			}
		} catch (emailErr: any) {
			console.warn(
				"[addFollowup] Email notification dispatch error:",
				emailErr.message,
			);
		}

		return res.json({
			success: true,
			message: "Follow-up recorded successfully",
			data: {
				id: existing._id.toString(),
				rfqId: existing.rfqId,
				followup: followupEntry,
				followups: existing.followups,
				remarks: existing.remarks,
				followupRemarks: existing.followupRemarks,
				nextActionDate: existing.nextActionDate,
				lastCallDate: existing.lastCallDate,
			},
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const deleteFollowup = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const { id, followupId } = req.params;
		if (!id || !followupId) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid follow-up ID" });
		}

		const existing: any = await Enquiry.findById(id);
		if (!existing) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		// Legacy timeline rows are parsed out of the followupRemarks text blob and
		// carry a synthetic `legacy-<index>` id. Remove the matching blob segment
		// using the exact split the client uses, so indices stay in sync.
		const legacyMatch = /^legacy-(\d+)$/.exec(followupId);
		if (legacyMatch) {
			const legacyIdx = Number(legacyMatch[1]);
			const blobEntries = String(existing.followupRemarks || "")
				.split(/\n\n+/)
				.filter(Boolean);
			if (legacyIdx >= blobEntries.length) {
				return res
					.status(404)
					.json({ success: false, message: "Follow-up not found" });
			}
			const [removedEntry] = blobEntries.splice(legacyIdx, 1);
			existing.followupRemarks = blobEntries.join("\n\n");
			if (!existing.followupRemarks) existing.remarks = "";

			await existing.save();

			await logActivity({
				userId: req.user?.userId,
				userEmail: req.user?.email || "User",
				action: "RFQ_FOLLOWUP_DELETED",
				details: {
					enquiryId: id,
					rfqId: existing.rfqId,
					note: removedEntry,
					legacy: true,
				},
			});

			return res.json({
				success: true,
				message: "Follow-up deleted successfully",
				data: {
					id: existing._id.toString(),
					followups: existing.followups,
					remarks: existing.remarks,
					followupRemarks: existing.followupRemarks,
					nextActionDate: existing.nextActionDate,
					lastCallDate: existing.lastCallDate,
				},
			});
		}

		if (!mongoose.Types.ObjectId.isValid(followupId)) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid follow-up ID" });
		}

		const deletedFollowup = existing.followups?.find(
			(followup: any) => followup._id?.toString() === followupId,
		);
		if (!deletedFollowup) {
			return res
				.status(404)
				.json({ success: false, message: "Follow-up not found" });
		}

		existing.followups = existing.followups.filter(
			(followup: any) => followup._id?.toString() !== followupId,
		);

		const historyEntries = String(existing.followupRemarks || "")
			.split(/\n\n+/)
			.filter(
				(entry: string) =>
					entry.trim() && !entry.includes(deletedFollowup.note),
			);
		existing.followupRemarks = historyEntries.join("\n\n");
		const latestFollowup = existing.followups[existing.followups.length - 1];
		existing.remarks = latestFollowup?.note || "";
		if (!latestFollowup) existing.lastCallDate = "";

		await existing.save();

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "User",
			action: "RFQ_FOLLOWUP_DELETED",
			details: {
				enquiryId: id,
				rfqId: existing.rfqId,
				note: deletedFollowup.note,
			},
		});

		return res.json({
			success: true,
			message: "Follow-up deleted successfully",
			data: {
				id: existing._id.toString(),
				followups: existing.followups,
				remarks: existing.remarks,
				followupRemarks: existing.followupRemarks,
				nextActionDate: existing.nextActionDate,
				lastCallDate: existing.lastCallDate,
			},
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const sendClientFollowupEmailApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const existing: any = await Enquiry.findById(id);
		if (!existing) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const clientEmail = req.body.clientEmail || existing.email;
		if (!clientEmail || !clientEmail.includes("@")) {
			return res.status(400).json({
				success: false,
				message: "Client email address is missing or invalid",
			});
		}

		let salesName = req.user?.email || "Sales Team";
		let salesEmail = req.user?.email || "";
		if (req.user?.userId) {
			const u: any = await User.findById(req.user.userId).lean();
			if (u && u.name) {
				salesName = u.name;
				salesEmail = u.email;
			}
		}

		const sent = await sendClientPostOfferFollowupEmail({
			toClientEmail: clientEmail,
			clientName: existing.contactPerson || existing.companyName,
			salesEmail,
			salesName,
			enquiry: {
				id: existing._id.toString(),
				rfqId: existing.rfqId,
				companyName: existing.companyName,
				offerNo: existing.offerNo,
				itemDescription: existing.itemDescription,
			},
		});

		if (!sent) {
			return res.status(500).json({
				success: false,
				message: "Failed to send client email. Please verify SMTP credentials.",
			});
		}

		const followupEntry = {
			type: "Email",
			note: `Sent client follow-up email regarding offer ${existing.offerNo || existing.rfqId} to ${clientEmail}`,
			author: `${salesName} (${salesEmail})`,
			authorEmail: salesEmail,
			createdAt: new Date().toISOString(),
		};

		if (!Array.isArray(existing.followups)) existing.followups = [];
		existing.followups.push(followupEntry);

		const headerStr = `[EMAIL - ${salesName} - ${getTodayIso()}]`;
		const newNoteText = `${headerStr}\nSent follow-up email to client <${clientEmail}> regarding offer status.`;
		existing.remarks = "Sent client follow-up email";
		existing.followupRemarks = existing.followupRemarks
			? `${newNoteText}\n\n${existing.followupRemarks}`
			: newNoteText;

		await existing.save();

		return res.json({
			success: true,
			message: `Follow-up email sent to client (${clientEmail})`,
			data: {
				id: existing._id.toString(),
				followups: existing.followups,
				followupRemarks: existing.followupRemarks,
			},
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const deleteEnquiry = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		if (req.user && !isAdmin(req.user)) {
			return res.status(403).json({
				success: false,
				message: "Sufficient privileges required to delete RFQ records.",
			});
		}

		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		await Enquiry.findByIdAndDelete(id);
		await Attachment.deleteMany({ enquiryId: id });

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_DELETED",
			details: { enquiryId: id },
		});

		return res.json({ success: true, message: "Enquiry deleted successfully" });
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const bulkDeleteEnquiries = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		if (req.user && !isAdmin(req.user)) {
			return res.status(403).json({
				success: false,
				message: "Sufficient privileges required to bulk delete RFQ records.",
			});
		}

		const { ids } = req.body;
		if (!Array.isArray(ids) || ids.length === 0) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid or empty ids array" });
		}

		const stringIds = ids.map((x: any) => String(x)).filter(Boolean);
		const result = await Enquiry.deleteMany({ _id: { $in: stringIds } });
		await Attachment.deleteMany({ enquiryId: { $in: stringIds } });

		await logActivity({
			userId: req.user?.userId,
			userEmail: req.user?.email || "SYSTEM",
			action: "RFQ_BULK_DELETED",
			details: { deletedCount: result.deletedCount, ids: stringIds },
		});

		return res.json({
			success: true,
			count: result.deletedCount,
			message: `Deleted ${result.deletedCount} enquiry(s)`,
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

export const importExcel = async (req: AuthenticatedRequest, res: Response) => {
	try {
		if (req.user && !isAdmin(req.user)) {
			return res.status(403).json({
				success: false,
				message: "Admin privileges required to import Excel data.",
			});
		}

		if (!req.file) {
			return res
				.status(400)
				.json({ success: false, message: "No Excel file provided" });
		}

		const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
		const sheetName = workbook.SheetNames[0];
		const rows: any[] = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);

		let createdCount = 0;
		for (const row of rows) {
			const companyName = String(
				row["Company Name"] || row["Company"] || row["company_name"] || "",
			).trim();
			const itemDescription = String(
				row["Item Description"] || row["Item"] || row["item_description"] || "",
			).trim();
			if (!companyName && !itemDescription) continue;

			let rfqId = String(row["RFQ ID"] || row["rfq_id"] || "").trim();
			if (!rfqId) {
				rfqId = await generateNextRfqId();
			}

			await Enquiry.create({
				rfqId,
				companyName,
				itemDescription,
				dateReceived: String(
					row["Date Received"] || row["date_received"] || getTodayIso(),
				),
				receivedOn: parseIsoDate(
					String(row["Date Received"] || row["date_received"] || getTodayIso()),
				),
				contactPerson: String(
					row["Contact Person"] || row["contact_person"] || "",
				),
				mobile: String(row["Mobile"] || row["mobile"] || ""),
				email: String(row["Email"] || row["email"] || ""),
				assignedTo: String(row["Assigned To"] || row["assigned_to"] || ""),
				assignedDate: row["Assigned To"] ? getTodayIso() : "",
				status: String(row["Status"] || row["status"] || "Open"),
				offerNo: String(row["Offer No"] || row["offer_no"] || ""),
				offerDate: parseIsoDate(
					String(row["Offer Date"] || row["offer_date"] || ""),
				),
				remarks: String(row["Remarks"] || row["remarks"] || ""),
			});
			createdCount++;
		}

		return res.json({
			success: true,
			message: `Successfully imported ${createdCount} enquiries from Excel.`,
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const recordOfferApi = async (req: any, res: Response) => {
	try {
		const { enquiry_id, rfq_id, offer_no, offer_number, offer_date } = req.body;
		const finalOfferNo = (offer_no || offer_number || "").trim();

		if (!finalOfferNo) {
			return res.status(400).json({ ok: false, error: "offer_no is required" });
		}

		let enquiry: any = null;
		if (enquiry_id) {
			enquiry = await Enquiry.findById(String(enquiry_id));
		}
		if (!enquiry && rfq_id) {
			enquiry = await Enquiry.findOne({ rfqId: String(rfq_id).trim() });
		}

		if (!enquiry) {
			return res
				.status(404)
				.json({ ok: false, error: "No enquiry matched enquiry_id / rfq_id" });
		}

		const finalOfferDate = parseIsoDate(offer_date) || getTodayIso();
		const already = enquiry.offerNo === finalOfferNo;

		const updated: any = await Enquiry.findByIdAndUpdate(
			enquiry._id,
			{
				offerNo: finalOfferNo,
				offerDate: finalOfferDate,
				status:
					enquiry.status === "Open" || enquiry.status === "Under review"
						? "Offer Sent"
						: enquiry.status,
			},
			{ new: true },
		);

		return res.json({
			ok: true,
			updated: !already,
			enquiry_id: updated._id.toString(),
			rfq_id: updated.rfqId,
			offer_no: updated.offerNo,
			offer_date: updated.offerDate,
		});
	} catch (error: any) {
		return res.status(500).json({ ok: false, error: error.message });
	}
};

export const automationCallbackApi = async (req: any, res: Response) => {
	try {
		const body = req.body || {};
		const enquiry_id = body.enquiry_id || body.enquiryId || req.params?.id;
		const rfq_id = body.rfq_id || body.rfqId;
		const offer_no = (
			body.offer_no ||
			body.offerNo ||
			body.offer_number ||
			""
		).trim();
		const offer_date = body.offer_date || body.offerDate;
		const costingText = (body.costing || body.costingDetails || "").trim();
		const technicalText = (
			body.technical ||
			body.technicalCalculation ||
			body.remarks ||
			""
		).trim();
		const status = (body.status || "").trim();

		let enquiry: any = null;
		if (enquiry_id) {
			enquiry = await Enquiry.findById(String(enquiry_id));
		}
		if (!enquiry && rfq_id) {
			enquiry = await Enquiry.findOne({ rfqId: String(rfq_id).trim() });
		}

		if (!enquiry) {
			return res
				.status(404)
				.json({ ok: false, error: "No enquiry matched enquiry_id / rfq_id" });
		}

		const updateData: any = {};
		if (offer_no) {
			updateData.offerNo = offer_no;
			updateData.offerDate = parseIsoDate(offer_date) || getTodayIso();
		}
		if (costingText) {
			updateData.costing = costingText;
		}
		if (technicalText) {
			updateData.technical = technicalText;
		}
		if (status) {
			updateData.status = status;
		} else if (
			offer_no &&
			(enquiry.status === "Open" || enquiry.status === "Under review")
		) {
			updateData.status = "Offer Sent";
		} else if (costingText && enquiry.status === "Open") {
			updateData.status = "Under review";
		}

		const updated: any = await Enquiry.findByIdAndUpdate(
			enquiry._id,
			updateData,
			{ new: true },
		);

		const attachedFiles: any[] = [];
		if (Array.isArray(req.files) && req.files.length > 0) {
			for (const file of req.files) {
				const fn = file.originalname || `automation_file_${Date.now()}`;
				let kind = "general";
				if (fn.toLowerCase().includes("offer")) kind = "offer";
				else if (fn.toLowerCase().includes("costing")) kind = "costing";

				const relPath = `enquiries/${enquiry._id}/${fn}`;

				const att: any = await Attachment.create({
					enquiryId: enquiry._id,
					filename: fn,
					contentType: file.mimetype || "application/octet-stream",
					size: file.size || file.buffer.length,
					objectKey: relPath,
					uploadedBy: "AUTOMATION_ENGINE",
					kind,
					data: file.buffer,
				});

				mirrorAttachmentToDrive(
					enquiry._id.toString(),
					fn,
					file.mimetype || "application/octet-stream",
					file.buffer,
					kind,
				)
					.then((res2) => {
						// Bytes are safe in Drive now: keep a pointer, drop the Mongo copy.
						if (res2?.success && res2.driveFileId) {
							Attachment.findByIdAndUpdate(att._id, {
								$set: { driveFileId: res2.driveFileId },
								$unset: { data: "" },
							}).catch(() => { });
						}
					})
					.catch(() => { });
				attachedFiles.push({
					id: att._id.toString(),
					filename: att.filename,
					kind,
				});
			}
		}

		return res.json({
			ok: true,
			success: true,
			enquiry_id: updated._id.toString(),
			rfq_id: updated.rfqId,
			offer_no: updated.offerNo,
			offer_date: updated.offerDate,
			status: updated.status,
			attachedFiles,
		});
	} catch (error: any) {
		return res.status(500).json({ ok: false, error: error.message });
	}
};

const generateOfferGeneratorSsoToken = (
	userEmail: string,
	roleName: string,
): string => {
	const secret = (
		process.env.AUTH_SECRET ||
		process.env.AUTOMATION_SECRET ||
		"dev-insecure-secret-change-me"
	).trim();
	const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60; // 12 hours
	const userRole = ["ADMIN", "CEO", "GM"].includes(
		(roleName || "").toUpperCase(),
	)
		? "admin"
		: "user";
	const payload = { u: userEmail || "user", r: userRole, exp };
	const raw = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
	return `${raw}.${sig}`;
};

const resolveUserContactDetails = async (
	rawName: string,
): Promise<{ email: string; mobile: string }> => {
	if (!rawName || !rawName.trim()) return { email: "", mobile: "" };
	const firstName = rawName.split("/")[0].trim();
	if (firstName.includes("@")) return { email: firstName, mobile: "" };

	const escaped = firstName.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");

	// 1. Exact case-insensitive match in User collection
	let user: any = await User.findOne({
		name: { $regex: new RegExp(`^${escaped}$`, "i") },
		status: "ACTIVE",
	}).lean();

	// 2. Word boundary match in User collection (e.g. "Shikha" -> "Shikha Sharma")
	if (!user) {
		user = await User.findOne({
			name: { $regex: new RegExp(`\\b${escaped}\\b`, "i") },
			status: "ACTIVE",
		}).lean();
	}

	// 3. Email prefix match in User collection (e.g. "kk" -> "kk@encon.co.in")
	if (!user) {
		user = await User.findOne({
			email: { $regex: new RegExp(`^${escaped}@`, "i") },
			status: "ACTIVE",
		}).lean();
	}

	if (user && user.email) {
		return { email: user.email, mobile: user.mobile || "" };
	}

	// 4. Exact / word / prefix match in AssigneeEmail collection
	let legacy: any = await AssigneeEmail.findOne({
		name: { $regex: new RegExp(`^${escaped}$`, "i") },
	}).lean();

	if (!legacy) {
		legacy = await AssigneeEmail.findOne({
			name: { $regex: new RegExp(`\\b${escaped}\\b`, "i") },
		}).lean();
	}

	if (!legacy) {
		legacy = await AssigneeEmail.findOne({
			email: { $regex: new RegExp(`^${escaped}@`, "i") },
		}).lean();
	}

	if (legacy && legacy.email) {
		return { email: legacy.email, mobile: "" };
	}

	return { email: "", mobile: "" };
};

const assignmentFields = [
	{ value: "assignedTo", id: "assignedToId" },
	{ value: "technical", id: "technicalId" },
	{ value: "salesResponsibility", id: "salesResponsibilityId" },
] as const;

async function normalizeAssignmentFields(data: any) {
	for (const field of assignmentFields) {
		const userId = data[field.id];
		const value = data[field.value];
		let user: any = null;
		if (!value) {
			data[field.id] = null;
			continue;
		}

		if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
			user = await User.findById(userId).lean();
		}
		if (!user && value) {
			const raw = String(value).trim();
			const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			user = await User.findOne({
				$or: [
					{ email: raw.toLowerCase() },
					{ name: new RegExp(`^${escaped}$`, "i") },
				],
			}).lean();
		}

		if (user) {
			data[field.value] = user.name;
			data[field.id] = user._id;
		}
	}
}

export const getAutomationUrlApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const enquiry: any = await Enquiry.findById(id);
		if (!enquiry) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const isLocal =
			process.env.NODE_ENV !== "production" ||
			(req.headers.host || "").includes("localhost") ||
			(req.headers.host || "").includes("127.0.0.1");

		const defaultUrl = isLocal
			? "http://127.0.0.1:8000"
			: "https://automation.encon.co.in";

		const baseUrl = (
			process.env.AUTOMATION_URL ||
			process.env.NEXT_PUBLIC_AUTOMATION_URL ||
			defaultUrl
		).trim();

		const userEmail = req.user?.email || "user@encon.co.in";
		const userRole = (req.user?.role || "").toUpperCase();
		const ssoToken = generateOfferGeneratorSsoToken(userEmail, userRole);

		// Always send the user to the automation dashboard root.
		// The offer generator fetches client details itself via /api/enquiry/{enquiry_id}
		// using the enquiry_id — no inline client data is embedded in the URL.
		const baseClean = baseUrl.replace(/\/+$/, "");

		const params = new URLSearchParams({
			sso_token: ssoToken,
			enquiry_id: enquiry._id.toString(),
			rfq_id: enquiry.rfqId || "",
		});

		const targetUrl = `${baseClean}/?${params.toString()}`;

		return res.json({
			success: true,
			targetUrl,
			params: Object.fromEntries(params.entries()),
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

/**
 * Service-to-service endpoint used by the Offer Generator to pull client
 * and resolved-contact details for a given enquiry.
 *
 * Auth: AUTOMATION_CALLBACK_TOKEN bearer token (same token the offer generator
 * uses for the callback/webhook endpoints). No user JWT required.
 *
 * Returns the same payload structure that rfq_prefill.js expects.
 */
export const getEnquiryServiceApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id || !mongoose.Types.ObjectId.isValid(id)) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		const enquiry: any = await Enquiry.findById(id).lean();
		if (!enquiry) {
			return res
				.status(404)
				.json({ success: false, message: "Enquiry not found" });
		}

		// Resolve technical and marketing staff contact details
		const [techInfo, salesInfo] = await Promise.all([
			resolveUserContactDetails(enquiry.technical || ""),
			resolveUserContactDetails(enquiry.salesResponsibility || ""),
		]);

		return res.json({
			success: true,
			data: {
				enquiry_id: enquiry._id.toString(),
				rfq_id: enquiry.rfqId || "",
				company: enquiry.companyName || "",
				contact: enquiry.contactPerson || "",
				email: enquiry.email || "",
				mobile: enquiry.mobile || "",
				item: enquiry.itemDescription || "",
				type: enquiry.type || "",
				marketing: enquiry.salesResponsibility || "",
				marketing_email: salesInfo.email || "",
				marketing_phone: salesInfo.mobile || "",
				technical: enquiry.technical || "",
				technical_email: techInfo.email || "",
				technical_phone: techInfo.mobile || "",
				assignedTo: enquiry.assignedTo || "",
				status: enquiry.status || "",
			},
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

/**
 * Service-to-service endpoint: returns a slim list of all enquiries for use
 * in the Offer Generator's RFQ import dropdown.
 *
 * Auth: AUTOMATION_CALLBACK_TOKEN (same as getEnquiryServiceApi).
 */
export const getEnquiryListServiceApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const enquiries: any[] = await Enquiry.find({})
			.select(
				"rfqId companyName contactPerson email mobile salesResponsibility status itemDescription assignedTo createdAt",
			)
			.sort({ _id: -1 })
			.limit(500)
			.lean();

		const data = enquiries.map((e) => ({
			id: e._id.toString(),
			enquiry_no: e.rfqId || "",
			company_name: e.companyName || "",
			contact_name: e.contactPerson || "",
			email: e.email || "",
			phone: e.mobile || "",
			owner: e.salesResponsibility || e.assignedTo || "",
			status: e.status || "",
			product: e.itemDescription || "",
		}));

		return res.json({ success: true, enquiries: data });
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const getDirectory = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		// 1. Fetch system users from DB (primary source of truth)
		const systemUsers: any[] = await User.find({ status: "ACTIVE" })
			.populate("roleId", "name")
			.select("name email roleId updatedAt lastLoginAt")
			.sort({ name: 1, updatedAt: -1, lastLoginAt: -1 })
			.lean();

		// Assignee selectors use real active User accounts only. Legacy directory
		// records and names discovered from old enquiries are not selectable users.
		return res.json({
			success: true,
			data: systemUsers.map((user) => ({
				id: user._id.toString(),
				name: user.name,
				email: user.email,
				role: user.roleId?.name || "",
				aliases: [],
			})),
		});

		// Fetch inactive/disabled users to exclude them from directory
		const inactiveUsers: any[] = await User.find({ status: { $ne: "ACTIVE" } })
			.select("name email")
			.lean();

		const inactiveEmailSet = new Set<string>();
		const inactiveNameSet = new Set<string>();

		inactiveUsers.forEach((u) => {
			if (u.email && u.email.trim()) {
				inactiveEmailSet.add(u.email.trim().toLowerCase());
			}
			if (u.name && u.name.trim()) {
				inactiveNameSet.add(u.name.trim().toLowerCase());
			}
		});

		// Map keyed by normalized email address to guarantee NO email duplicates
		const emailMap = new Map<
			string,
			{
				id: string;
				name: string;
				email: string;
				role: string;
				aliases: Set<string>;
				isUser: boolean;
			}
		>();

		// Helper to index system users by email
		systemUsers.forEach((u) => {
			if (u.email && u.email.trim()) {
				const emailKey = u.email.trim().toLowerCase();
				const primaryName = u.name ? u.name.trim() : u.email.trim();
				emailMap.set(emailKey, {
					id: u._id.toString(),
					name: primaryName,
					email: u.email.trim(),
					role: u.roleId?.name || "",
					aliases: new Set<string>(),
					isUser: true,
				});
			}
		});

		// 2. Fetch legacy assignees (AssigneeEmail collection)
		const legacyAssignees: any[] = await AssigneeEmail.find().lean();
		// Build lookup from legacy name to email
		const legacyNameToEmailMap = new Map<string, string>();

		legacyAssignees.forEach((a) => {
			if (!a.name || !a.name.trim()) return;
			const normName = a.name.trim().toLowerCase();
			const normEmail = a.email ? a.email.trim().toLowerCase() : "";

			// Skip if legacy assignee belongs to an inactive/disabled user account
			if (
				(normEmail && inactiveEmailSet.has(normEmail)) ||
				inactiveNameSet.has(normName)
			) {
				return;
			}

			if (normEmail) {
				legacyNameToEmailMap.set(normName, normEmail);
				if (emailMap.has(normEmail)) {
					// Add legacy name as an alias to the main user entry
					const existing = emailMap.get(normEmail)!;
					if (existing.name.toLowerCase() !== normName) {
						existing.aliases.add(a.name.trim());
					}
				} else {
					// Add as new entry if email not present in system Users
					emailMap.set(normEmail, {
						id: "",
						name: a.name.trim(),
						email: a.email.trim(),
						role: "",
						aliases: new Set<string>(),
						isUser: false,
					});
				}
			}
		});

		// 3. Scan distinct string names in Enquiry collection
		const [assignedToNames, salesNames, techNames] = await Promise.all([
			Enquiry.distinct("assignedTo"),
			Enquiry.distinct("salesResponsibility"),
			Enquiry.distinct("technical"),
		]);

		// Build lookup of known primary names and existing aliases
		const knownNamesMap = new Map<string, string>(); // normName -> emailKey
		for (const [emailKey, entry] of emailMap.entries()) {
			knownNamesMap.set(entry.name.toLowerCase(), emailKey);
			entry.aliases.forEach((alias) => {
				knownNamesMap.set(alias.toLowerCase(), emailKey);
			});
		}

		const unmappedNamesSet = new Set<string>();
		const legacyAliasMigrations: {
			oldName: string;
			entry: { id: string; name: string };
		}[] = [];

		[...assignedToNames, ...salesNames, ...techNames].forEach((val) => {
			if (!val) return;
			String(val)
				.split("/")
				.forEach((t: string) => {
					const trimmed = t.trim();
					if (!trimmed) return;
					const normTrimmed = trimmed.toLowerCase();

					// Skip inactive/disabled names
					if (inactiveNameSet.has(normTrimmed)) {
						return;
					}

					// If already mapped to an active email
					if (knownNamesMap.has(normTrimmed)) {
						return;
					}

					// Check if legacy name maps to an email
					if (legacyNameToEmailMap.has(normTrimmed)) {
						const mappedEmail = legacyNameToEmailMap.get(normTrimmed)!;
						if (emailMap.has(mappedEmail)) {
							const existing = emailMap.get(mappedEmail)!;
							if (existing.name.toLowerCase() !== normTrimmed) {
								existing.aliases.add(trimmed);
								knownNamesMap.set(normTrimmed, mappedEmail);
							}
							return;
						}
					}

					// Check if string contains email in parentheses e.g. "J. P Sir (vadodara@encon.co.in)"
					const match = trimmed.match(/\(([^)]+@[^)]+)\)/);
					if (match && match[1]) {
						const extractedEmail = match[1].trim().toLowerCase();
						if (inactiveEmailSet.has(extractedEmail)) {
							return; // Skip inactive user email
						}
						if (emailMap.has(extractedEmail)) {
							const existing = emailMap.get(extractedEmail)!;
							if (existing.name.toLowerCase() !== normTrimmed) {
								existing.aliases.add(trimmed);
								knownNamesMap.set(normTrimmed, extractedEmail);
							}
							return;
						}
					}

					// A renamed user can leave a legacy short name behind (e.g. Gautam -> Gautam kumar).
					// Only reconcile when exactly one active system user is a name-prefix match.
					const prefixMatches = Array.from(emailMap.values()).filter(
						(entry) =>
							entry.id &&
							(entry.name.toLowerCase().startsWith(normTrimmed) ||
								normTrimmed.startsWith(entry.name.toLowerCase())),
					);
					if (prefixMatches.length === 1) {
						const existing = prefixMatches[0];
						existing.aliases.add(trimmed);
						knownNamesMap.set(normTrimmed, existing.email.toLowerCase());
						legacyAliasMigrations.push({ oldName: trimmed, entry: existing });
						return;
					}

					// If it's a completely unmapped string without email
					unmappedNamesSet.add(trimmed);
				});
		});

		for (const migration of legacyAliasMigrations) {
			for (const field of [
				"assignedTo",
				"technical",
				"salesResponsibility",
			] as const) {
				await Enquiry.updateMany(
					{ [field]: migration.oldName },
					{
						$set: {
							[field]: migration.entry.name,
							[`${field}Id`]: migration.entry.id,
						},
					},
				);
			}
			await AssigneeEmail.deleteMany({ name: migration.oldName });
		}

		// 4. Construct final deduplicated list
		const result = [
			...Array.from(emailMap.values()).map((entry) => ({
				id: entry.id,
				name: entry.name,
				email: entry.email,
				role: entry.role,
				aliases: Array.from(entry.aliases),
			})),
			...Array.from(unmappedNamesSet).map((name) => ({
				name,
				email: "",
				role: "",
				aliases: [],
			})),
		];

		result.sort((a, b) => a.name.localeCompare(b.name));

		return res.json({ success: true, data: result });
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const saveDirectory = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		if (req.user && !isAdmin(req.user)) {
			return res.status(403).json({
				success: false,
				message: "Admin privileges required to update assignee directory.",
			});
		}

		const { items } = req.body;
		if (!Array.isArray(items)) {
			return res
				.status(400)
				.json({ success: false, message: "Expected items array" });
		}

		let renamedCount = 0;
		const cascadeWarnings: string[] = [];
		for (const item of items) {
			const orig = (item.origName || "").trim();
			const name = (item.name || "").trim();
			const email = (item.email || "").trim();
			const userId = String(item.id || "").trim();
			const isSystemUser =
				!!userId && mongoose.Types.ObjectId.isValid(userId);

			if (!name) continue;

			if (orig && orig.toLowerCase() !== name.toLowerCase()) {
				if (isSystemUser) {
					// This row is a real account, so the rename has to move the account.
					// It used to rewrite only the enquiry labels, leaving the User on the
					// old name: every RFQ then carried a label matching no account, which
					// reads as a brand-new assignee holding all of that user's enquiries.
					await User.findByIdAndUpdate(userId, { name });
					const cascade = await applyAssigneeIdentityChange({
						userId,
						oldName: orig,
						newName: name,
					});
					// Say so in the response: some RFQs may still be labelled with a name
					// that more than one account uses, which the directory cannot resolve.
					cascadeWarnings.push(...cascade.warnings);
					cascade.warnings.forEach((w) =>
						console.warn(`[rename cascade] directory user ${userId}: ${w}`),
					);
					await dropStaleDirectoryAlias(orig, userId);
				} else {
					// No User account behind the name, so there is no link to follow and the
					// label is all we have. That is only safe when no live account bears the
					// name as well - otherwise those rows belong to somebody with an id, and
					// rewriting them here would move a real person's queue to a typed-in label.
					const bearsName = await User.countDocuments({
						name: new RegExp(
							`^${orig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
							"i",
						),
					});
					if (bearsName) {
						cascadeWarnings.push(
							`"${orig}" is also an account name, so its RFQs were left alone - rename that account instead of its directory entry.`,
						);
					} else {
						// Token by token, so a shared RFQ keeps its other assignee.
						await renameAssigneeLabel(orig, name);
						await AssigneeEmail.deleteMany({ name: orig });
					}
				}
				renamedCount++;
			}

			// Directory aliases only make sense for names that are not an account, and
			// must never keep pointing at a name the user no longer has.
			if (!isSystemUser) {
				await AssigneeEmail.findOneAndUpdate(
					{ name },
					{ name, email },
					{ upsert: true, new: true },
				);
			}
		}

		return res.json({
			success: true,
			message: `Directory updated successfully.${renamedCount ? ` Renamed ${renamedCount} assignee(s).` : ""}${cascadeWarnings.length ? ` Note: ${cascadeWarnings.join(" ")}` : ""}`,
		});
	} catch (error: any) {
		return res.status(400).json({ success: false, message: error.message });
	}
};

// Track in-progress background ingests so we don't queue duplicates
let _ingestRunning = false;

export const syncInboxApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		console.log(
			`📥 [syncInboxApi] Sync request triggered by user: ${req.user?.email || "SYSTEM"}`,
		);
		if (!InboxService.isConfigured()) {
			console.warn(
				"⚠️ [syncInboxApi] Inbox is not configured. Missing IMAP_USER or IMAP_PASSWORD.",
			);
			return res.status(400).json({
				success: false,
				message:
					"Inbox is not configured. Please set IMAP_USER & IMAP_PASSWORD in environment variables.",
			});
		}

		if (_ingestRunning) {
			const stats = InboxService.getLastIngestStats();
			return res.status(202).json({
				success: true,
				message:
					"Inbox sync already in progress. Check /inbox-status for updates.",
				stats,
			});
		}

		// Respond immediately — don't hold the HTTP connection open during IMAP + Drive uploads
		const triggeredBy = req.user?.email || "SYSTEM";
		const userId = req.user?.userId;

		res.status(202).json({
			success: true,
			message:
				"Inbox sync started in background. Check /inbox-status for results.",
			stats: InboxService.getLastIngestStats(),
		});

		// Run ingest fully in background after response is sent
		_ingestRunning = true;
		setImmediate(async () => {
			try {
				const createdCount = await InboxService.ingest();
				const stats = InboxService.getLastIngestStats();
				console.log(
					`✅ [syncInboxApi] Background ingest finished. Created: ${createdCount}, Stats:`,
					stats,
				);

				await logActivity({
					userId,
					userEmail: triggeredBy,
					action: "INBOX_SYNC",
					details: stats,
				}).catch(() => {});
			} catch (bgErr: any) {
				console.error(
					"❌ [syncInboxApi Background Error]:",
					bgErr?.stack || bgErr?.message || bgErr,
				);
			} finally {
				_ingestRunning = false;
			}
		});
	} catch (error: any) {
		_ingestRunning = false;
		console.error(
			"❌ [syncInboxApi Error Stack]:",
			error?.stack || error?.message || error,
		);
		return res.status(500).json({
			success: false,
			message: error?.message || "Inbox sync failed",
			errorDetails: error?.stack || String(error),
		});
	}
};

export const getInboxStatusApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		return res.json({
			success: true,
			isConfigured: InboxService.isConfigured(),
			syncInProgress: _ingestRunning,
			stats: InboxService.getLastIngestStats(),
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const openDriveFolderApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const driveUrl = await ensureEnquiryDriveFolder(id);
		return res.json({
			success: true,
			driveFolderUrl: driveUrl,
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};

export const syncDriveFolderApi = async (
	req: AuthenticatedRequest,
	res: Response,
) => {
	try {
		const id = req.params.id;
		if (!id) {
			return res
				.status(400)
				.json({ success: false, message: "Invalid enquiry ID" });
		}

		const attachments: any[] = await Attachment.find({ enquiryId: id }).lean();
		let synced = 0;
		for (const att of attachments) {
			if (att.data && att.data.length > 0) {
				await mirrorAttachmentToDrive(
					id,
					att.filename,
					att.contentType,
					att.data,
					att.kind,
				);
				synced++;
			}
		}

		const driveUrl = await ensureEnquiryDriveFolder(id);
		return res.json({
			success: true,
			message: `Synced ${synced} attachment(s) to Google Drive folder`,
			driveFolderUrl: driveUrl,
		});
	} catch (error: any) {
		return res.status(500).json({ success: false, message: error.message });
	}
};
