import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const authStatusSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  accountEmail: z.string().nullable().optional(),
  subscriptionType: z.string().nullable().optional(),
  expiresAt: z.number().nullable().optional(),
  expiresInMinutes: z.number().nullable().optional(),
  refreshTokenExpiresAt: z.number().nullable().optional(),
  hasRefreshToken: z.boolean(),
  isExpired: z.boolean(),
  deadFlag: z.boolean(),
});
export type AuthStatus = z.infer<typeof authStatusSchema>;

export const rpcContract = defineRpcContract({
  auth_status: {
    input: z.null(),
    output: authStatusSchema,
  },
  start_login: {
    input: z.null(),
    output: z.object({
      sessionId: z.string(),
      authUrl: z.string(),
    }),
  },
  submit_code: {
    input: z.object({
      sessionId: z.string(),
      code: z.string().trim().min(1),
    }),
    output: z.object({
      success: z.boolean(),
      error: z.string().optional(),
      status: authStatusSchema.optional(),
    }),
  },
  cancel_login: {
    input: z.object({ sessionId: z.string() }),
    output: z.object({ cancelled: z.boolean() }),
  },
  clean_credentials: {
    input: z.null(),
    output: z.object({ cleaned: z.boolean() }),
  },
});

const AUTH_CHANGED_CHANNEL = "claude-auth-changed";
const INTERACTION_RENDERER_ID = "claude-auth-interaction";

// Find or extract the python helper script
function getPythonScriptPath(log: BbPluginApi["log"]): string {
  const candidates = [
    "/Users/rogerserra/Dev/bb-plugin-claude-auth/scripts/pty_auth.py",
    path.resolve(__dirname, "../scripts/pty_auth.py"),
    path.resolve(__dirname, "scripts/pty_auth.py"),
    path.resolve(process.cwd(), "scripts/pty_auth.py"),
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }

  log.warn(`Python script not found in candidates: ${candidates.join(", ")}`);
  return candidates[0];
}

interface ActiveLoginSession {
  sessionId: string;
  proc: ReturnType<typeof spawn>;
  authUrl: string;
  resolveResult?: (res: { success: boolean; error?: string; status?: AuthStatus }) => void;
  timer: NodeJS.Timeout;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info(`Claude Auth plugin loading: __dirname=${__dirname}`);

  const pythonScript = getPythonScriptPath(bb.log);

  const activeSessions = new Map<string, ActiveLoginSession>();

  function cleanupSession(sessionId: string) {
    const session = activeSessions.get(sessionId);
    if (session) {
      clearTimeout(session.timer);
      try {
        session.proc.stdin?.write("CANCEL\n");
        session.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      activeSessions.delete(sessionId);
    }
  }

  bb.onDispose(() => {
    for (const sessionId of activeSessions.keys()) {
      cleanupSession(sessionId);
    }
    activeSessions.clear();
    bb.log.info("Claude Auth plugin disposed");
  });

  async function fetchStatus(): Promise<AuthStatus> {
    return new Promise((resolve) => {
      const proc = spawn("/usr/bin/python3", [pythonScript, "status"]);
      let out = "";
      proc.stdout.on("data", (d) => {
        out += d.toString();
      });
      proc.on("close", () => {
        try {
          const parsed = JSON.parse(out.trim());
          resolve(parsed);
        } catch {
          resolve({
            loggedIn: false,
            authMethod: "none",
            hasRefreshToken: false,
            isExpired: true,
            deadFlag: false,
          });
        }
      });
      proc.on("error", () => {
        resolve({
          loggedIn: false,
          authMethod: "none",
          hasRefreshToken: false,
          isExpired: true,
          deadFlag: false,
        });
      });
    });
  }

  async function cleanCredentials(): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn("/usr/bin/python3", [pythonScript, "clean"]);
      proc.on("close", () => {
        resolve(true);
      });
      proc.on("error", () => {
        resolve(false);
      });
    });
  }

  async function startLoginSession(): Promise<{ sessionId: string; authUrl: string }> {
    const sessionId = randomUUID();
    return new Promise((resolve, reject) => {
      const proc = spawn("/usr/bin/python3", [pythonScript, "login"], {
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let resolved = false;

      const timeout = setTimeout(() => {
        cleanupSession(sessionId);
        if (!resolved) {
          reject(new Error("Timeout waiting for Claude authorization URL"));
        }
      }, 300_000); // 5 minutes

      proc.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString();
        if (!resolved) {
          const match = stdoutBuf.match(/AUTH_URL:\s*(https:\/\/[^\s\r\n]+)/);
          if (match) {
            resolved = true;
            const authUrl = match[1];
            const session: ActiveLoginSession = {
              sessionId,
              proc,
              authUrl,
              timer: timeout,
            };
            activeSessions.set(sessionId, session);
            resolve({ sessionId, authUrl });
          }
        } else {
          // Check for final result
          const session = activeSessions.get(sessionId);
          if (session?.resolveResult) {
            if (stdoutBuf.includes("SUCCESS:")) {
              fetchStatus().then((st) => {
                session.resolveResult?.({ success: true, status: st });
                cleanupSession(sessionId);
              });
            } else if (stdoutBuf.includes("ERROR:") || stdoutBuf.includes("Invalid code")) {
              const errMatch = stdoutBuf.match(/(?:ERROR:|Invalid code)[^\r\n]*/);
              session.resolveResult?.({
                success: false,
                error: errMatch ? errMatch[0] : "Authentication failed",
              });
              cleanupSession(sessionId);
            }
          }
        }
      });

      proc.on("error", (err) => {
        if (!resolved) {
          clearTimeout(timeout);
          reject(err);
        }
      });

      proc.on("close", () => {
        const session = activeSessions.get(sessionId);
        if (session?.resolveResult) {
          fetchStatus().then((st) => {
            if (st.loggedIn) {
              session.resolveResult?.({ success: true, status: st });
            } else {
              session.resolveResult?.({ success: false, error: "Process closed before authentication completed" });
            }
            cleanupSession(sessionId);
          });
        }
      });
    });
  }

  async function submitLoginCode(sessionId: string, code: string): Promise<{ success: boolean; error?: string; status?: AuthStatus }> {
    const session = activeSessions.get(sessionId);
    if (!session) {
      return { success: false, error: "Login session expired or invalid" };
    }

    return new Promise((resolve) => {
      session.resolveResult = resolve;
      try {
        session.proc.stdin.write(`CODE: ${code}\n`);
      } catch (err) {
        resolve({ success: false, error: err instanceof Error ? err.message : String(err) });
        cleanupSession(sessionId);
      }
    });
  }

  // Register RPC handlers
  bb.rpc.register(rpcContract, {
    async auth_status() {
      return await fetchStatus();
    },
    async start_login() {
      return await startLoginSession();
    },
    async submit_code({ sessionId, code }) {
      const result = await submitLoginCode(sessionId, code);
      if (result.success) {
        bb.realtime.publish(AUTH_CHANGED_CHANNEL, { status: result.status });
      }
      return result;
    },
    async cancel_login({ sessionId }) {
      cleanupSession(sessionId);
      return { cancelled: true };
    },
    async clean_credentials() {
      const cleaned = await cleanCredentials();
      bb.realtime.publish(AUTH_CHANGED_CHANNEL, {});
      return { cleaned };
    },
  });

  // Register Agent Tools
  bb.agents.registerTool({
    name: "claude_auth_status",
    description: "Check the authentication status of Claude Code CLI, including token expiration and subscription type.",
    presentation: {
      label: {
        pending: "Checking Claude Code auth status",
        completed: "Checked Claude Code auth status",
      },
    },
    parameters: z.object({}),
    async execute() {
      const status = await fetchStatus();
      if (!status.loggedIn) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Claude Code CLI is NOT logged in.\n` +
                `- Email: ${status.accountEmail ?? "Unknown"}\n` +
                `- Subscription: ${status.subscriptionType ?? "None"}\n` +
                `- Has Refresh Token: ${status.hasRefreshToken ? "Yes" : "No (expired or missing)"}\n` +
                `- Status: Expired or logged out.\n\n` +
                `Call claude_auth_login to sign in from your browser/mobile device.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Claude Code CLI is LOGGED IN.\n` +
              `- Email: ${status.accountEmail ?? "Unknown"}\n` +
              `- Subscription: ${status.subscriptionType ?? "Active"}\n` +
              `- Token Expires In: ${status.expiresInMinutes !== null && status.expiresInMinutes !== undefined ? `${status.expiresInMinutes} minutes` : "Unknown"}\n` +
              `- Has Auto-Refresh Token: ${status.hasRefreshToken ? "Yes (auto-renews daily)" : "No (will expire daily)"}`,
          },
        ],
      };
    },
  });

  bb.agents.registerTool({
    name: "claude_auth_login",
    description: "Authenticate Claude Code CLI. Shows an interactive card in the chat composer allowing mobile or remote login via browser.",
    presentation: {
      label: {
        pending: "Starting Claude Code authentication",
        completed: "Claude Code authentication form displayed",
      },
    },
    parameters: z.object({}),
    async execute(_input, { threadId }) {
      const status = await fetchStatus();
      let session: { sessionId: string; authUrl: string };
      try {
        session = await startLoginSession();
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Failed to initiate Claude login: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }

      if (threadId) {
        // Render interaction form in thread
        void (async () => {
          try {
            const inputResult = await bb.ui.requestInput({
              threadId,
              rendererId: INTERACTION_RENDERER_ID,
              title: "Claude Code Authentication",
              payload: {
                sessionId: session.sessionId,
                authUrl: session.authUrl,
                accountEmail: status.accountEmail,
              },
              timeoutMs: 300_000,
            });

            if (inputResult.outcome === "cancelled") {
              cleanupSession(session.sessionId);
              await bb.sdk.threads.send({
                threadId,
                input: [{ type: "text", text: "Claude Code authentication was cancelled by the user.", mentions: [] }],
                mode: "steer-if-active",
              });
              return;
            }

            const code = (inputResult.value as { code?: string })?.code?.trim();
            if (!code) {
              cleanupSession(session.sessionId);
              await bb.sdk.threads.send({
                threadId,
                input: [{ type: "text", text: "No authorization code was provided.", mentions: [] }],
                mode: "steer-if-active",
              });
              return;
            }

            const res = await submitLoginCode(session.sessionId, code);
            if (res.success) {
              bb.realtime.publish(AUTH_CHANGED_CHANNEL, { status: res.status });
              await bb.sdk.threads.send({
                threadId,
                input: [
                  {
                    type: "text",
                    text: `✅ **Successfully authenticated Claude Code CLI!**\n` +
                      `- Account: ${res.status?.accountEmail ?? "Active"}\n` +
                      `- Subscription: ${res.status?.subscriptionType ?? "Max/Pro"}\n` +
                      `- Auto-refresh: ${res.status?.hasRefreshToken ? "Active (will no longer expire daily)" : "Standard"}\n\n` +
                      `You can now run Claude commands and provider agents smoothly.`,
                    mentions: [],
                  },
                ],
                mode: "steer-if-active",
              });
            } else {
              await bb.sdk.threads.send({
                threadId,
                input: [
                  {
                    type: "text",
                    text: `❌ Authentication failed: ${res.error ?? "Invalid code"}. Please try calling \`claude_auth_login\` again.`,
                    mentions: [],
                  },
                ],
                mode: "steer-if-active",
              });
            }
          } catch (e) {
            cleanupSession(session.sessionId);
          }
        })();

        return "The Claude Code login card is now on your screen. Tap the link to authenticate on your mobile browser, copy the code, paste it into the form, and submit.";
      }

      return `Please visit this URL on your phone or browser to authenticate:\n\n${session.authUrl}\n\nSession ID: ${session.sessionId}`;
    },
  });

  // Register CLI Command: bb claude-auth
  bb.cli.register({
    name: "claude-auth",
    summary: "Manage Claude Code CLI authentication and remote login",
    commands: [
      {
        name: "status",
        summary: "Show Claude Code authentication status and expiration",
        usage: "bb claude-auth status [--json]",
      },
      {
        name: "clean",
        summary: "Clean up broken or dead keychain credentials",
        usage: "bb claude-auth clean",
      },
      {
        name: "login",
        summary: "Start Claude Code login and print authorization link",
        usage: "bb claude-auth login",
      },
      {
        name: "submit",
        summary: "Submit authorization code for an active login session",
        usage: "bb claude-auth submit <sessionId> <code>",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const cleanArgs = argv.filter((a) => a !== "--json");
      const command = cleanArgs[0];

      switch (command) {
        case "status":
        case undefined: {
          const st = await fetchStatus();
          if (json) {
            return { exitCode: 0, stdout: JSON.stringify(st, null, 2) };
          }
          const lines = [
            `Claude Code CLI Auth Status:`,
            `  Logged In:         ${st.loggedIn ? "YES" : "NO"}`,
            `  Account:           ${st.accountEmail ?? "None"}`,
            `  Subscription:      ${st.subscriptionType ?? "None"}`,
            `  Has Refresh Token: ${st.hasRefreshToken ? "YES (silently auto-renews)" : "NO (will expire daily)"}`,
            `  Expires In:        ${st.expiresInMinutes !== null && st.expiresInMinutes !== undefined ? `${st.expiresInMinutes} mins` : "Expired / N/A"}`,
          ];
          return { exitCode: 0, stdout: lines.join("\n") };
        }
        case "clean": {
          await cleanCredentials();
          return { exitCode: 0, stdout: "Cleaned Claude Code credentials and dead session flags." };
        }
        case "login": {
          try {
            const session = await startLoginSession();
            const text = [
              "Visit this URL in your browser to sign in:",
              "",
              session.authUrl,
              "",
              `Session ID: ${session.sessionId}`,
              "",
              "To complete login via CLI, run:",
              `bb claude-auth submit ${session.sessionId} <code-from-browser>`,
            ].join("\n");
            return { exitCode: 0, stdout: text };
          } catch (err) {
            return { exitCode: 1, stderr: err instanceof Error ? err.message : String(err) };
          }
        }
        case "submit": {
          let sessionId = cleanArgs[1];
          let code = cleanArgs[2];
          // Handle flags if passed like --session and --code
          for (let i = 1; i < cleanArgs.length; i++) {
            if (cleanArgs[i] === "--session" && cleanArgs[i + 1]) {
              sessionId = cleanArgs[i + 1];
              i++;
            } else if (cleanArgs[i] === "--code" && cleanArgs[i + 1]) {
              code = cleanArgs[i + 1];
              i++;
            }
          }
          if (!sessionId || !code) {
            return { exitCode: 1, stderr: "Usage: bb claude-auth submit <sessionId> <code>" };
          }
          const res = await submitLoginCode(sessionId, code);
          if (res.success) {
            bb.realtime.publish(AUTH_CHANGED_CHANNEL, { status: res.status });
            return {
              exitCode: 0,
              stdout: `Successfully authenticated Claude Code CLI for ${res.status?.accountEmail ?? "user"}!`,
            };
          } else {
            return { exitCode: 1, stderr: `Authentication failed: ${res.error ?? "Invalid code"}` };
          }
        }
      }

      return { exitCode: 1, stderr: "Unknown command. Run 'bb claude-auth status' or 'bb claude-auth login'" };
    },
  });

  bb.log.info("Claude Auth plugin ready");
}
