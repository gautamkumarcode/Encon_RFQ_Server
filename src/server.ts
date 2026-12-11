import cookieParser from "cookie-parser";
import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import helmet from "helmet";
import mongoose from "mongoose";

import activityRoutes from "./routes/activityRoutes";
import appRoutes from "./routes/appRoutes";
import attendanceRoutes from "./routes/attendanceRoutes";
import authRoutes from "./routes/authRoutes";
import clientRoutes from "./routes/clientRoutes";
import dashboardRoutes from "./routes/dashboardRoutes";
import employeeRoutes from "./routes/employeeRoutes";
import holidayRoutes from "./routes/holidayRoutes";
import leaveRoutes from "./routes/leaveRoutes";
import notificationRoutes from "./routes/notificationRoutes";
import officeRoutes from "./routes/officeRoutes";
import orderRoutes from "./routes/orderRoutes";
import rfqRoutes from "./routes/rfqRoutes";
import roleRoutes from "./routes/roleRoutes";
import tallyRoutes from "./routes/tallyRoutes";
import userRoutes from "./routes/userRoutes";

import { InboxService } from "./services/inboxService";
import { RfqNotificationService } from "./services/rfqNotificationService";
import { runAutoAbsentMarking } from "./controllers/attendanceController";

import { connectDB } from "./config/db";

dotenv.config();

// Initialize MongoDB Connection
connectDB().catch((err) => console.error("MongoDB Initialization Error:", err));

const app = express();
const PORT = process.env.PORT || 5000;

// Ensure DB connection is warm for Vercel serverless requests
app.use(async (req, res, next) => {
	if (req.path === "/health") return next();
	try {
		await connectDB();
		next();
	} catch (err: any) {
		res.status(500).json({
			success: false,
			message: "Database Connection Failed: " + (err?.message || err),
		});
	}
});

app.use(
	helmet({
		crossOriginResourcePolicy: { policy: "cross-origin" },
		crossOriginEmbedderPolicy: false,
	}),
);

const allowedOrigins = [
	"http://localhost:3000",
	"http://localhost:3001",
	"http://127.0.0.1:3000",
	...(process.env.FRONTEND_URL
		? process.env.FRONTEND_URL.split(",").map((u) => u.trim())
		: []),
];

const corsOptions: cors.CorsOptions = {
	origin: (origin, callback) => {
		if (
			!origin ||
			allowedOrigins.some(
				(allowed) => origin === allowed || origin.startsWith(allowed),
			) ||
			/\.vercel\.app$/.test(origin)
		) {
			callback(null, true);
		} else {
			console.warn(`🚫 CORS blocked origin: ${origin}`);
			callback(new Error("Not allowed by CORS"));
		}
	},
	credentials: true,
	methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
	allowedHeaders: [
		"Content-Type",
		"Authorization",
		"X-Requested-With",
		"Accept",
		"Origin",
	],
	exposedHeaders: ["Content-Disposition"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions) as any);
app.use(cookieParser());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// API Routes
app.get("/health", (req, res) => {
	res.json({
		status: "OK",
		service: "Encon Core API Gateway",
		timestamp: new Date().toISOString(),
	});
});

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/roles", roleRoutes);
app.use("/api/applications", appRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/activity", activityRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/rfq", rfqRoutes);
app.use("/api/tally", tallyRoutes);
app.use("/api/clients", clientRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/offices", officeRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/holidays", holidayRoutes);
app.use("/api/leaves", leaveRoutes);

// Global Error Handler
app.use(
	(
		err: any,
		req: express.Request,
		res: express.Response,
		next: express.NextFunction,
	) => {
		console.error("Unhandled Error:", err);
		res.status(500).json({
			success: false,
			message: err.message || "Internal Server Error",
		});
	},
);

if (require.main === module || !process.env.VERCEL) {
	const intervals: NodeJS.Timeout[] = [];
	const timeouts: NodeJS.Timeout[] = [];

	const server = app.listen(PORT, () => {
		console.log(`🚀 Encon Core Server running on port ${PORT}`);
		console.log(`📡 Health Check: http://localhost:${PORT}/health`);

		// Background Inbox Poller (matches Python IMAP_POLL_SECONDS)
		const pollSecs = parseInt(process.env.IMAP_POLL_SECONDS || "300", 10);
		if (pollSecs > 0 && InboxService.isConfigured()) {
			console.log(
				`✉️ Email Inbox Poller active (syncing every ${pollSecs} seconds)`,
			);
			intervals.push(
				setInterval(() => {
					InboxService.ingest().catch((err) =>
						console.error("[Background Inbox Poller] Error:", err),
					);
				}, pollSecs * 1000),
			);
		}

		// Background RFQ TAT Expiration & Overdue Notification Poller (runs every 1 hour)
		intervals.push(
			setInterval(
				() => {
					RfqNotificationService.checkAndSendTatReminders().catch((err) =>
						console.error("[Background TAT Notification Poller] Error:", err),
					);
				},
				60 * 60 * 1000,
			),
		);

		// Background Auto-Absent Marker (hourly): closes each branch's working day
		// as ABSENT for employees who never punched, once that branch's workEnd
		// has passed in local time. Idempotent - late punches still clear it.
		const markAbsentSoon = () =>
			runAutoAbsentMarking().catch((err) =>
				console.error("[Background Auto-Absent Marker] Error:", err),
			);
		timeouts.push(setTimeout(markAbsentSoon, 60 * 1000)); // after DB warm-up, then hourly
		intervals.push(setInterval(markAbsentSoon, 60 * 60 * 1000));
	});

	const shutdown = (signal: string) => {
		console.log(`🛑 Received ${signal}. Shutting down gracefully...`);
		intervals.forEach(clearInterval);
		timeouts.forEach(clearTimeout);
		server.close(() => {
			mongoose.disconnect().finally(() => process.exit(0));
		});
		setTimeout(() => process.exit(1), 10000).unref();
	};

	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
}

export default app;
