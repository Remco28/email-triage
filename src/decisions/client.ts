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
const DEFAULT_MODEL = "models/gemini-decision-2";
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
): Array<Record<string, unknown>> {
  return questions.map((q) => {
    if (q.type === "noul") {
      return {
        id: q.id,
        question: q.instructions,
        type: "NOUL",
      };
    }
    if (q.type === "score") {
      const levels = Array.isArray(q.criteria)
        ? q.criteria
        : ["Low", "Medium", "High"];
      return {
        id: q.id,
        question: q.instructions,
        type: "SCORE",
        rubric: levels,
      };
    }
    const choices =
      q.criteria && !Array.isArray(q.criteria)
        ? q.criteria
        : { a: "Option A", b: "Option B" };
    return {
      id: q.id,
      question: q.instructions,
      type: "CHOICE",
      choices,
    };
  });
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
  const rawResults = (raw["decisions"] ??
    raw["results"] ??
    raw["answers"] ??
    []) as Array<Record<string, unknown>>;

  // Build strict ID map when IDs are present; reject duplicate IDs cleanly
  const byId = new Map<string, Record<string, unknown>>();
  let anyHasId = false;
  let hasDuplicateId = false;
  for (const r of rawResults) {
    const rid = r["id"] !== undefined && r["id"] !== null ? String(r["id"]) : "";
    if (rid) {
      anyHasId = true;
      if (byId.has(rid)) hasDuplicateId = true;
      else byId.set(rid, r);
    }
  }

  const canUsePositional =
    !anyHasId && rawResults.length === questions.length;

  let hasMissingOrInvalid = hasDuplicateId;
  let hasGatingQuestions = false;
  let allGatingMatchActOn = true;
  let anyGatingConfidentlyDisqualifies = false;
  const gatingConfidences: number[] = [];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const found = anyHasId
      ? byId.get(q.id)
      : canUsePositional
        ? rawResults[i]
        : undefined;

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

    const rawLabel = found["answer"] ?? found["choice"] ?? found["label"];
    if (rawLabel === undefined || rawLabel === null || String(rawLabel).trim() === "") {
      hasMissingOrInvalid = true;
      answers[q.id] = { label: "unknown", confidence: 0 };
      if (actOn) allGatingMatchActOn = false;
      continue;
    }
    const label = String(rawLabel).trim();

    // Do not fall back to a question's numeric `score` as confidence; require explicit numeric confidence/probability
    const rawConf = found["confidence"] ?? found["probability"];
    const confNum =
      typeof rawConf === "number"
        ? rawConf
        : typeof rawConf === "string" && rawConf.trim() !== ""
          ? Number(rawConf)
          : Number.NaN;
    if (!Number.isFinite(confNum) || confNum < 0 || confNum > 1) {
      hasMissingOrInvalid = true;
      answers[q.id] = { label, confidence: 0 };
      if (actOn) allGatingMatchActOn = false;
      continue;
    }

    const probs =
      typeof found["probabilities"] === "object" &&
      found["probabilities"] !== null
        ? (found["probabilities"] as Record<string, number>)
        : undefined;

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

  const usage = raw["usageMetadata"] as Record<string, unknown> | undefined;
  const inputTokens = Number(usage?.["promptTokenCount"] ?? 0);

  return {
    answers,
    overallConfidence,
    hasMissingOrInvalid,
    allGatingMatchActOn,
    anyGatingConfidentlyDisqualifies,
    hasGatingQuestions,
    inputTokens,
  };
}

export class DecisionsRunner {
  constructor(
    private readonly repo: TriageRepository,
    private readonly secrets: SecretStore,
    private readonly fetchFn: FetchLike = fetch,
    private readonly concurrency = 6
  ) {}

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
          contents: [
            { parts: [{ text: "Subject: Weekly 50% off sale newsletter" }] },
          ],
          questions: [
            {
              id: "is_promo",
              question: "Is this a promotional marketing email?",
              type: "NOUL",
            },
          ],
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
          actionType: "evaluate",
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
          actionType: "evaluate",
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

        const payload = {
          model: DEFAULT_MODEL,
          systemInstruction: input.rubric.goal,
          contents: [{ parts: [{ text: contextText }] }],
          questions: toApiQuestions(input.rubric.questions),
        };

        const res = await this.fetchFn(DECISIONS_ENDPOINT, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
        });

        totalCalls++;
        if (!res.ok) {
          const errText = await res.text();
          throw new Error(
            `Decisions API error (${res.status}): ${errText.slice(0, 200)}`
          );
        }

        const bodyJson = (await res.json()) as Record<string, unknown>;
        const parsed = parseDecisionResponse(bodyJson, input.rubric.questions);
        const usedTokens =
          parsed.inputTokens > 0 ? parsed.inputTokens : estTokens;
        totalTokens += usedTokens;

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
