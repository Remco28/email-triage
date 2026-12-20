import type { TriageRepository } from "../db/repository.ts";
import { GEMINI_API_KEY_SECRET, type SecretStore } from "../platform/secrets.ts";
import { collectProtectionReasons } from "../shared/protection.ts";
import type {
  DecisionBucket,
  DecisionItemResult,
  DecisionQuestion,
  DecisionRubric,
  MessageRecord,
  ThreadHistory,
} from "../shared/types.ts";

const DECISIONS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";
const DEFAULT_MODEL = "gemini-decision-2";
const INPUT_COST_PER_MILLION_USD = 0.1;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface DecisionsBatchReport {
  api_key_configured: boolean;
  model: string;
  evaluated_count: number;
  high_certainty_uids: number[];
  escalate_tier2_uids: number[];
  protected_uids: number[];
  estimated_input_tokens: number;
  estimated_cost_usd: number;
  results: DecisionItemResult[];
  fallback_note?: string;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function buildCompactContext(
  msg: MessageRecord,
  thread: ThreadHistory,
  snippet: string | null
): string {
  const lines: string[] = [
    `Sender: ${msg.sender_address} (domain: ${msg.sender_domain})`,
    `Subject: ${msg.subject}`,
    `Sent: ${msg.sent_at}`,
    `Has-List-Unsubscribe: ${msg.has_list_unsubscribe ? "yes" : "no"}`,
    `Attachments: ${msg.has_attachments && (msg.attachment_names?.length ?? 0) > 0 ? msg.attachment_names!.slice(0, 6).join(", ") : msg.has_attachments ? "yes" : "none"}`,
    `Folder: ${msg.folder}`,
    `Thread-Summary: ${thread.message_count} messages, has_user_reply=${thread.has_user_reply ? "yes" : "no"}, multi_human=${thread.has_multi_human_exchange ? "yes" : "no"}, participants=[${thread.participants.slice(0, 6).join(", ")}]`,
  ];

  if (thread.chain.length > 0) {
    lines.push("Thread-Chronology:");
    for (const c of thread.chain.slice(-8)) {
      lines.push(
        `  - [${c.sent_at}] ${c.is_from_self ? "(USER) " : ""}${c.from} | ${c.subject}`
      );
    }
  }

  if (snippet) {
    lines.push(`Body-Snippet:\n${snippet}`);
  }

  return lines.join("\n");
}

function toApiQuestions(
  questions: DecisionQuestion[]
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const q of questions) {
    if (q.type === "noul") {
      out[q.id] = {
        type: "noul",
        instructions: q.instructions,
      };
    } else if (q.type === "score") {
      const levels =
        Array.isArray(q.criteria) && q.criteria.length >= 2
          ? q.criteria
          : ["Low", "Medium", "High"];
      out[q.id] = {
        type: "score",
        instructions: q.instructions,
        criteria: levels,
      };
    } else {
      const choices =
        q.criteria && !Array.isArray(q.criteria)
          ? q.criteria
          : { a: "Option A", b: "Option B" };
      out[q.id] = {
        type: "choice",
        instructions: q.instructions,
        criteria: choices,
      };
    }
  }
  return out;
}

function parseStrictFiniteNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}

function parseDecisionResponse(
  raw: Record<string, unknown>,
  questions: DecisionQuestion[]
): {
  answers: DecisionItemResult["answers"];
  overallConfidence: number;
  hasMissingOrInvalid: boolean;
  allGatingMatchActOn: boolean;
  anyGatingConfidentlyDisqualifies: boolean;
  hasGatingQuestions: boolean;
  inputTokens: number;
} {
  const answers: DecisionItemResult["answers"] = {};

  // Official live /v1beta/decisions returns `answers` as an object keyed by question ID:
  //   { answers: { q1: { noul: 0.96, confidence: 0.94 }, q2: { choice: "promo", confidence: 0.89 } }, usage: { total_input_tokens: ... } }
  // Also accept array-shaped `decisions`/`results` for backward-compatible test mocks.
  const answersMap =
    typeof raw["answers"] === "object" &&
    raw["answers"] !== null &&
    !Array.isArray(raw["answers"])
      ? (raw["answers"] as Record<string, unknown>)
      : null;

  const rawArray = answersMap
    ? []
    : ((raw["decisions"] ?? raw["results"] ?? raw["answers"] ?? []) as Array<
        Record<string, unknown>
      >);

  // Build strict ID map when array items carry IDs; reject duplicate IDs cleanly
  const byId = new Map<string, Record<string, unknown>>();
  let anyHasId = false;
  let hasDuplicateId = false;
  for (const r of rawArray) {
    if (typeof r !== "object" || r === null) continue;
    const rid = r["id"] !== undefined && r["id"] !== null ? String(r["id"]) : "";
    if (rid) {
      anyHasId = true;
      if (byId.has(rid)) hasDuplicateId = true;
      else byId.set(rid, r);
    }
  }

  const canUsePositional =
    !answersMap && !anyHasId && rawArray.length === questions.length;

  let hasMissingOrInvalid = hasDuplicateId;
  let hasGatingQuestions = false;
  let allGatingMatchActOn = true;
  let anyGatingConfidentlyDisqualifies = false;
  const gatingConfidences: number[] = [];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    let found: Record<string, unknown> | undefined;
    if (answersMap) {
      const entry = answersMap[q.id];
      if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
        found = entry as Record<string, unknown>;
      }
    } else if (anyHasId) {
      found = byId.get(q.id);
    } else if (canUsePositional) {
      found = rawArray[i];
    }

    const actOn =
      Array.isArray(q.act_on) && q.act_on.length > 0
        ? new Set(q.act_on.map((s) => s.trim().toLowerCase()))
        : null;
    if (actOn) hasGatingQuestions = true;

    if (!found) {
      hasMissingOrInvalid = true;
      answers[q.id] = { label: "missing", confidence: 0 };
      if (actOn) allGatingMatchActOn = false;
      continue;
    }

    let label: string | null = null;
    let confNum = Number.NaN;
    let probs: Record<string, number> | undefined =
      typeof found["probabilities"] === "object" &&
      found["probabilities"] !== null &&
      !Array.isArray(found["probabilities"])
        ? (found["probabilities"] as Record<string, number>)
        : undefined;

    // 1. Live /v1beta/decisions `noul` shape: { noul: <p_yes 0..1>, confidence?: <0..1> }
    if (q.type === "noul" && found["noul"] !== undefined) {
      const pYes = parseStrictFiniteNumber(found["noul"]);
      if (Number.isFinite(pYes) && pYes >= 0 && pYes <= 1) {
        label = pYes >= 0.5 ? "yes" : "no";
        confNum =
          found["confidence"] !== undefined
            ? parseStrictFiniteNumber(found["confidence"])
            : Math.max(pYes, 1 - pYes);
        probs = probs ?? { yes: pYes, no: 1 - pYes };
      }
    } else if (
      q.type === "score" &&
      found["score"] !== undefined &&
      found["answer"] === undefined &&
      found["label"] === undefined
    ) {
      // 2. Live /v1beta/decisions `score` shape: { score: <0..N-1>, confidence: <0..1> }
      const scoreVal = parseStrictFiniteNumber(found["score"]);
      if (Number.isFinite(scoreVal) && scoreVal >= 0) {
        const rounded = Math.round(scoreVal);
        label =
          Array.isArray(q.criteria) && q.criteria[rounded] !== undefined
            ? String(q.criteria[rounded]).trim()
            : String(rounded);
        confNum = parseStrictFiniteNumber(
          found["confidence"] ?? found["probability"]
        );
      }
    } else {
      // 3. `choice` / explicit answer shape: { choice|answer|label|value, confidence|probability }
      const rawLabel =
        found["choice"] ?? found["answer"] ?? found["label"] ?? found["value"];
      if (
        rawLabel !== undefined &&
        rawLabel !== null &&
        String(rawLabel).trim() !== ""
      ) {
        label = String(rawLabel).trim();
      }
      confNum = parseStrictFiniteNumber(
        found["confidence"] ?? found["probability"]
      );
      if (!Number.isFinite(confNum) && label && probs && label in probs) {
        confNum = parseStrictFiniteNumber(probs[label]);
      }
    }

    if (!label) {
      hasMissingOrInvalid = true;
      answers[q.id] = { label: "unknown", confidence: 0 };
      if (actOn) allGatingMatchActOn = false;
      continue;
    }

    if (!Number.isFinite(confNum) || confNum < 0 || confNum > 1) {
      hasMissingOrInvalid = true;
      answers[q.id] = { label, confidence: 0 };
      if (actOn) allGatingMatchActOn = false;
      continue;
    }

    answers[q.id] = {
      label,
      confidence: confNum,
      ...(probs ? { probabilities: probs } : {}),
    };

    if (actOn) {
      gatingConfidences.push(confNum);
      if (!actOn.has(label.toLowerCase())) {
        allGatingMatchActOn = false;
        anyGatingConfidentlyDisqualifies = true;
      }
    }
  }

  const overallConfidence =
    !hasMissingOrInvalid && gatingConfidences.length > 0
      ? Math.min(...gatingConfidences)
      : 0;

  const usage = (raw["usage"] ?? raw["usageMetadata"]) as
    | Record<string, unknown>
    | undefined;
  const inputTokens = Number(
    usage?.["total_input_tokens"] ??
      usage?.["inputTokenCount"] ??
      usage?.["promptTokenCount"] ??
      0
  );

  return {
    answers,
    overallConfidence,
    hasMissingOrInvalid,
    allGatingMatchActOn,
    anyGatingConfidentlyDisqualifies,
    hasGatingQuestions,
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
  };
}

export class DecisionsRunner {
  constructor(
    private readonly repo: TriageRepository,
    private readonly secrets: SecretStore,
    private readonly fetchFn: FetchLike = fetch,
    private readonly concurrency = 4
  ) {}

  private async postDecisionWithRetry(
    apiKey: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const maxRetries = 4;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await this.fetchFn(DECISIONS_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      const errText = await res.text();
      if ((res.status === 429 || res.status === 503) && attempt < maxRetries) {
        const retryAfterHdr = Number(res.headers?.get?.("retry-after") ?? "");
        const bodyRetryMatch = errText.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
        const bodyRetrySec = bodyRetryMatch ? Number(bodyRetryMatch[1]) : Number.NaN;
        const suggestedSec =
          Number.isFinite(retryAfterHdr) && retryAfterHdr > 0
            ? retryAfterHdr
            : Number.isFinite(bodyRetrySec) && bodyRetrySec > 0
              ? bodyRetrySec
              : 0;
        const baseMs =
          suggestedSec > 0
            ? Math.min(35_000, Math.ceil(suggestedSec * 1000))
            : 1000 * Math.pow(2, attempt);
        const jitterMs = Math.floor(Math.random() * 400);
        await new Promise((r) => setTimeout(r, baseMs + jitterMs));
        continue;
      }
      throw new Error(
        `Decisions API error (${res.status}): ${errText.slice(0, 200)}`
      );
    }
    throw new Error("Decisions API retry loop exhausted.");
  }

  async getApiKey(): Promise<string | null> {
    const stored = await this.secrets.get(GEMINI_API_KEY_SECRET);
    if (stored && stored.trim()) return stored.trim();
    return null;
  }

  async verifyApiKey(apiKey: string): Promise<{ ok: boolean; error?: string }> {
    const trimmed = apiKey.trim();
    if (!trimmed) return { ok: false, error: "API key is empty." };
    try {
      const res = await this.fetchFn(DECISIONS_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": trimmed,
        },
        body: JSON.stringify({
          model: DEFAULT_MODEL,
          input: [
            {
              type: "text",
              text: "Subject: Weekly 50% off sale newsletter",
            },
          ],
          questions: {
            is_promo: {
              type: "noul",
              instructions: "Is this a promotional marketing email?",
            },
          },
        }),
      });
      if (!res.ok) {
        const errText = await res.text();
        return {
          ok: false,
          error: `Decisions API returned ${res.status}: ${errText.slice(0, 200)}`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async evaluateBatch(input: {
    account_id: string;
    folder: string;
    uids: number[];
    rubric: DecisionRubric;
    include_body?: boolean;
    allow_expired_auth_cleanup?: boolean;
  }): Promise<DecisionsBatchReport> {
    // Validate unique question IDs
    const seenQ = new Set<string>();
    for (const q of input.rubric.questions) {
      if (seenQ.has(q.id)) {
        throw new Error(`Duplicate rubric question id: "${q.id}"`);
      }
      seenQ.add(q.id);
    }

    const highThreshold = Math.max(
      0.7,
      Math.min(1, input.rubric.high_certainty_threshold ?? 0.9)
    );
    const lowThreshold = Math.max(
      0,
      Math.min(highThreshold, input.rubric.low_certainty_threshold ?? 0.6)
    );

    const messages = this.repo.getMessagesByUids(
      input.account_id,
      input.folder,
      input.uids
    );

    const apiKey = await this.getApiKey();
    if (!apiKey) {
      const results: DecisionItemResult[] = [];
      const escalate: number[] = [];
      const protect: number[] = [];

      for (const msg of messages) {
        const thread = this.repo.inspectThreadHistory(
          input.account_id,
          msg.thread_key
        );
        const cachedBody = input.include_body
          ? this.repo.getEphemeralBody(
              input.account_id,
              msg.folder,
              msg.uid,
              msg.uidvalidity
            )
          : null;
        const protectionReasons = collectProtectionReasons({
          msg,
          thread,
          snippet: cachedBody?.plain_snippet ?? null,
          isWhitelisted: this.repo.isSenderWhitelisted(
            msg.account_id,
            msg.sender_address
          ),
          actionType: input.rubric.intended_action ?? "evaluate",
          allowExpiredAuthCleanup: Boolean(input.allow_expired_auth_cleanup),
          requireInspectedBody: true,
        });
        const isProtected = protectionReasons.length > 0;
        if (isProtected) {
          protect.push(msg.uid);
          this.repo.updateMessageScore({
            account_id: input.account_id,
            folder: msg.folder,
            uid: msg.uid,
            uidvalidity: msg.uidvalidity,
            score: 0,
            tier: "rule",
            bucket: "protect",
            reason: protectionReasons.join("; "),
            protected_reason: protectionReasons.join("; "),
            status: "scored",
          });
        } else {
          escalate.push(msg.uid);
        }
        results.push({
          uid: msg.uid,
          folder: msg.folder,
          thread_key: msg.thread_key,
          sender_address: msg.sender_address,
          subject: msg.subject,
          sent_at: msg.sent_at,
          has_user_reply: thread.has_user_reply,
          answers: {},
          overall_confidence: 0,
          bucket: isProtected ? "protect" : "escalate_tier2",
          protection_reasons: protectionReasons,
        });
      }

      return {
        api_key_configured: false,
        model: DEFAULT_MODEL,
        evaluated_count: messages.length,
        high_certainty_uids: [],
        escalate_tier2_uids: escalate,
        protected_uids: protect,
        estimated_input_tokens: 0,
        estimated_cost_usd: 0,
        results,
        fallback_note:
          "No Google Decisions API key is configured in Accounts & Keys. Protected items were flagged deterministically; inspect escalate_tier2_uids directly or add a Gemini API key in the UI.",
      };
    }

    const results: DecisionItemResult[] = new Array(messages.length);
    let totalTokens = 0;
    let totalCalls = 0;
    // Deduplicate identical-context messages within one batch (prevents Google's
    // per-second identical-payload 429 QPS limit on repetitive alerts & cuts API cost)
    const batchDedup = new Map<
      string,
      Promise<ReturnType<typeof parseDecisionResponse>>
    >();

    let cursor = 0;
    const worker = async () => {
      while (cursor < messages.length) {
        const idx = cursor++;
        const msg = messages[idx]!;
        const thread = this.repo.inspectThreadHistory(
          input.account_id,
          msg.thread_key
        );
        const cachedBody = input.include_body
          ? this.repo.getEphemeralBody(
              input.account_id,
              msg.folder,
              msg.uid,
              msg.uidvalidity
            )
          : null;
        const snippet = cachedBody?.plain_snippet ?? null;
        const protectionReasons = collectProtectionReasons({
          msg,
          thread,
          snippet,
          isWhitelisted: this.repo.isSenderWhitelisted(
            msg.account_id,
            msg.sender_address
          ),
          actionType: input.rubric.intended_action ?? "evaluate",
          allowExpiredAuthCleanup: Boolean(input.allow_expired_auth_cleanup),
          requireInspectedBody: true,
        });

        const contextText = buildCompactContext(msg, thread, snippet);
        const estTokens =
          estimateTokens(contextText) +
          estimateTokens(JSON.stringify(input.rubric.questions));

        // Short-circuit API call for deterministically protected threads/whitelisted senders/critical keywords
        if (protectionReasons.length > 0) {
          results[idx] = {
            uid: msg.uid,
            folder: msg.folder,
            thread_key: msg.thread_key,
            sender_address: msg.sender_address,
            subject: msg.subject,
            sent_at: msg.sent_at,
            has_user_reply: thread.has_user_reply,
            answers: {},
            overall_confidence: 0,
            bucket: "protect",
            protection_reasons: protectionReasons,
          };
          this.repo.updateMessageScore({
            account_id: input.account_id,
            folder: msg.folder,
            uid: msg.uid,
            uidvalidity: msg.uidvalidity,
            score: 0,
            tier: "rule",
            bucket: "protect",
            reason: protectionReasons.join("; "),
            protected_reason: protectionReasons.join("; "),
            status: "scored",
          });
          continue;
        }

        const dedupKey = JSON.stringify([
          msg.sender_address,
          msg.subject,
          msg.has_list_unsubscribe,
          msg.folder,
          thread.message_count,
          thread.has_user_reply,
          thread.has_multi_human_exchange,
          snippet ?? "",
        ]);

        let decisionPromise = batchDedup.get(dedupKey);
        let reusedFromDedup = true;
        if (!decisionPromise) {
          reusedFromDedup = false;
          const payload = {
            model: DEFAULT_MODEL,
            input: [
              {
                type: "text",
                text: `${input.rubric.goal}\n\n${contextText}`,
              },
            ],
            questions: toApiQuestions(input.rubric.questions),
          };
          decisionPromise = this.postDecisionWithRetry(apiKey, payload).then(
            (bodyJson) => parseDecisionResponse(bodyJson, input.rubric.questions)
          );
          batchDedup.set(dedupKey, decisionPromise);
        }

        const parsed = await decisionPromise;
        if (!reusedFromDedup) {
          totalCalls++;
          const usedTokens =
            parsed.inputTokens > 0 ? parsed.inputTokens : estTokens;
          totalTokens += usedTokens;
        }

        // Polarity-aware bucketing (F02):
        // - Missing/invalid answers or rubrics without explicit `act_on` ALWAYS escalate (never high_certainty).
        // - Any gating answer NOT in `act_on` with confidence >= highThreshold -> protect (confident keep!).
        // - All gating answers in `act_on` with min confidence >= highThreshold -> high_certainty.
        let bucket: DecisionBucket;
        const itemProtectReasons: string[] = [];

        if (parsed.hasMissingOrInvalid || !parsed.hasGatingQuestions) {
          bucket = "escalate_tier2";
        } else if (
          parsed.allGatingMatchActOn &&
          parsed.overallConfidence >= highThreshold
        ) {
          bucket = "high_certainty";
        } else if (parsed.anyGatingConfidentlyDisqualifies) {
          // Check whether any disqualifying gating question is high confidence -> protect, else escalate
          const hasHighKeep = input.rubric.questions.some((q) => {
            if (!q.act_on?.length) return false;
            const ans = parsed.answers[q.id];
            if (!ans) return false;
            const allowed = new Set(q.act_on.map((s) => s.trim().toLowerCase()));
            return (
              !allowed.has(ans.label.toLowerCase()) &&
              ans.confidence >= highThreshold
            );
          });
          if (hasHighKeep) {
            bucket = "protect";
            itemProtectReasons.push(
              "Decisions API high-confidence keep (answer outside act_on)"
            );
          } else {
            bucket = "escalate_tier2";
          }
        } else if (parsed.overallConfidence >= lowThreshold) {
          bucket = "escalate_tier2";
        } else {
          bucket = "protect";
          itemProtectReasons.push("Decisions API confidence below low threshold");
        }

        const actionScore =
          bucket === "high_certainty" ? parsed.overallConfidence : 0;

        results[idx] = {
          uid: msg.uid,
          folder: msg.folder,
          thread_key: msg.thread_key,
          sender_address: msg.sender_address,
          subject: msg.subject,
          sent_at: msg.sent_at,
          has_user_reply: thread.has_user_reply,
          answers: parsed.answers,
          overall_confidence: parsed.overallConfidence,
          bucket,
          protection_reasons: itemProtectReasons,
        };

        this.repo.updateMessageScore({
          account_id: input.account_id,
          folder: msg.folder,
          uid: msg.uid,
          uidvalidity: msg.uidvalidity,
          score: actionScore,
          tier: "tier1_decisions",
          bucket,
          action_type: input.rubric.intended_action ?? null,
          reason: `${input.rubric.name}: ${Object.entries(parsed.answers)
            .map(
              ([k, v]) => `${k}=${v.label} (${Math.round(v.confidence * 100)}%)`
            )
            .join(", ")}`,
          status: "scored",
        });
      }
    };

    const workers = Array.from(
      { length: Math.min(this.concurrency, Math.max(1, messages.length)) },
      () => worker()
    );
    await Promise.all(workers);

    const estimatedCostUsd =
      (totalTokens / 1_000_000) * INPUT_COST_PER_MILLION_USD;

    if (totalCalls > 0) {
      this.repo.recordMetrics(input.account_id, {
        decisions_calls: totalCalls,
        decisions_input_tokens: totalTokens,
        decisions_cost_usd: estimatedCostUsd,
      });
    }

    const highUids: number[] = [];
    const escalateUids: number[] = [];
    const protectedUids: number[] = [];

    for (const r of results) {
      if (r.bucket === "high_certainty") highUids.push(r.uid);
      else if (r.bucket === "escalate_tier2") escalateUids.push(r.uid);
      else protectedUids.push(r.uid);
    }

    return {
      api_key_configured: true,
      model: DEFAULT_MODEL,
      evaluated_count: results.length,
      high_certainty_uids: highUids,
      escalate_tier2_uids: escalateUids,
      protected_uids: protectedUids,
      estimated_input_tokens: totalTokens,
      estimated_cost_usd: estimatedCostUsd,
      results,
    };
  }
}
