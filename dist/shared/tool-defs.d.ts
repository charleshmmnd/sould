/**
 * MCP tool definitions — single source of truth for tool list returned via
 * ListToolsRequestSchema. Imported by both the legacy mcp-server.ts (which
 * runs handlers in-process) and the new mcp-client (which forwards calls
 * to the daemon over IPC).
 *
 * Schema is JSON Schema draft-07 compatible; matches the @modelcontextprotocol
 * SDK's expected shape. Adding a new tool requires three coordinated edits:
 *   1. Append to MCP_TOOLS below.
 *   2. Add the IPC method name to IPC_METHODS in shared/ipc-types.ts.
 *   3. Register a handler in src/daemon/index.ts (and a stub in mcp-server.ts
 *      while the legacy entry point still exists during the migration).
 *
 * Map between MCP tool name (snake_case) and IPC method (dotted camelCase) is
 * the MCP_TO_IPC_METHOD constant. The thin client uses it to translate tool
 * calls into JSON-RPC method names without case-converting at runtime.
 */
import type { IpcMethod } from "./ipc-types.js";
export declare const MCP_TOOLS: readonly [{
    readonly name: "recall";
    readonly description: "Search the persistent memory graph for past knowledge, concepts, artifacts, skills, and conversation history.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly query: {
                readonly type: "string";
                readonly description: "Natural language search query";
            };
            readonly scope: {
                readonly type: "string";
                readonly enum: readonly ["all", "memories", "concepts", "turns", "artifacts", "skills", "reflections"];
                readonly description: "Narrow search to a specific knowledge type (default: all)";
            };
            readonly limit: {
                readonly type: "number";
                readonly description: "Max results to return (1-15, default: 5)";
                readonly minimum: 1;
                readonly maximum: 15;
            };
        };
        readonly required: readonly ["query"];
    };
}, {
    readonly name: "core_memory";
    readonly description: "Manage always-loaded memory directives. Tier 0 entries appear every turn (identity, rules). Tier 1 entries are session-pinned.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["list", "add", "update", "deactivate"];
                readonly description: "Operation to perform";
            };
            readonly tier: {
                readonly type: "number";
                readonly enum: readonly [0, 1];
                readonly description: "Memory tier (0=always, 1=session)";
            };
            readonly category: {
                readonly type: "string";
                readonly enum: readonly ["identity", "rules", "tools", "operations", "general"];
                readonly description: "Category for the directive";
            };
            readonly text: {
                readonly type: "string";
                readonly description: "Content of the directive (for add/update)";
            };
            readonly priority: {
                readonly type: "number";
                readonly description: "Priority 0-100 (higher = loaded first)";
            };
            readonly id: {
                readonly type: "string";
                readonly description: "Record ID (for update/deactivate)";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "introspect";
    readonly description: "Inspect the memory database: health status, table counts, record verification, and predefined reports.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["status", "count", "verify", "query", "migrate", "trends", "stats", "soul"];
                readonly description: "Diagnostic action to perform";
            };
            readonly table: {
                readonly type: "string";
                readonly description: "Table name (for count/verify)";
            };
            readonly filter: {
                readonly type: "string";
                readonly enum: readonly ["active", "inactive", "recent_24h", "with_embedding", "unresolved"];
                readonly description: "Filter preset (for count)";
            };
            readonly record_id: {
                readonly type: "string";
                readonly description: "Record ID (for verify)";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "fetch_pending_work";
    readonly description: "Claim the next pending background work item for processing. Returns instructions and data for extraction, reflection, skill, or soul work. Call repeatedly until it returns empty.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {};
    };
}, {
    readonly name: "commit_work_results";
    readonly description: "Submit processed results for a pending work item. Persists extracted knowledge, reflections, skills, or soul documents to the memory database.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly work_id: {
                readonly type: "string";
                readonly description: "The work item ID from fetch_pending_work";
            };
            readonly results: {
                readonly type: "object";
                readonly description: "The extraction results — JSON object or plain text depending on work type";
            };
        };
        readonly required: readonly ["work_id", "results"];
    };
}, {
    readonly name: "create_knowledge_gems";
    readonly description: "Direct-write structured knowledge from an external source (PDF, article, doc) into the memory graph. Each gem becomes a concept; a source artifact is created and linked to every gem via 'derived_from'; cross-link edges between gems are created from the 'links' array. Use for foreground extraction tasks where there is no session transcript for the daemon to chew on.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly source: {
                readonly type: "string";
                readonly description: "Source identifier (e.g. file path, URL, doc title)";
            };
            readonly source_type: {
                readonly type: "string";
                readonly description: "Source type (e.g. 'pdf', 'article', 'book')";
                readonly default: "document";
            };
            readonly source_description: {
                readonly type: "string";
                readonly description: "One-line description of the source";
            };
            readonly gems: {
                readonly type: "array";
                readonly description: "Array of knowledge gems. Each gem is one concept.";
                readonly items: {
                    readonly type: "object";
                    readonly properties: {
                        readonly name: {
                            readonly type: "string";
                            readonly description: "Short identifier used for cross-link resolution";
                        };
                        readonly content: {
                            readonly type: "string";
                            readonly description: "The actual insight text — this is what gets embedded and stored";
                        };
                        readonly importance: {
                            readonly type: "number";
                            readonly description: "Reserved for future use (concepts do not currently store importance)";
                        };
                    };
                    readonly required: readonly ["name", "content"];
                };
            };
            readonly links: {
                readonly type: "array";
                readonly description: "Cross-link edges between gems. Each link references gems by name.";
                readonly items: {
                    readonly type: "object";
                    readonly properties: {
                        readonly from: {
                            readonly type: "string";
                            readonly description: "Source gem name";
                        };
                        readonly to: {
                            readonly type: "string";
                            readonly description: "Target gem name";
                        };
                        readonly edge: {
                            readonly type: "string";
                            readonly description: "Relation name: 'broader', 'narrower', or 'related_to'";
                        };
                    };
                    readonly required: readonly ["from", "to", "edge"];
                };
            };
        };
        readonly required: readonly ["source", "gems"];
    };
}, {
    readonly name: "memory_health";
    readonly description: "Substrate self-audit. Returns structured JSON with status (green/yellow/red), connection state, record counts, embedding-gap percentage, pending-work backlog, and diagnostic warnings. Use this to check whether the memory system is healthy before heavy writes or when debugging stale retrievals.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {};
    };
}, {
    readonly name: "link_hierarchy";
    readonly description: "Explicitly assert a parent→child concept relationship. Writes broader/narrower edges between the two concepts (creating them via commitKnowledge if they don't exist). Use when you KNOW 'X is a kind of Y' and want to seal the hierarchy rather than hoping embedding-similarity detection finds it.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly parent: {
                readonly type: "string";
                readonly description: "The broader concept (e.g. 'authentication')";
            };
            readonly child: {
                readonly type: "string";
                readonly description: "The narrower concept (e.g. 'JWT validation')";
            };
            readonly source: {
                readonly type: "string";
                readonly description: "Optional provenance tag";
            };
        };
        readonly required: readonly ["parent", "child"];
    };
}, {
    readonly name: "record_finding";
    readonly description: "Structured save for findings you want to remember permanently. Routes through commitKnowledge so the memory auto-seals about_concept edges. Use when you have a decision, correction, preference, or fact worth preserving across sessions.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly finding_type: {
                readonly type: "string";
                readonly enum: readonly ["decision", "correction", "preference", "fact", "inference"];
                readonly description: "decision = choice-with-rationale; correction = user corrected a belief; preference = user workflow signal; fact = technical knowledge";
            };
            readonly text: {
                readonly type: "string";
                readonly description: "The finding itself — specific, standalone, useful when recalled in isolation";
            };
            readonly why: {
                readonly type: "string";
                readonly description: "Optional rationale — appended to text as 'Rationale: ...'";
            };
            readonly importance: {
                readonly type: "number";
                readonly description: "1-10. Defaults to type-appropriate: correction=9, decision=7, preference=7, fact=6";
            };
            readonly verified: {
                readonly type: "boolean";
                readonly description: "true only if you checked this yourself in this session (ran it, read the file, or the user said it). Leave out for anything passed on or inferred: it is stored as assumed.";
            };
            readonly evidence: {
                readonly type: "string";
                readonly description: "What the claim rests on: the command and its result, the file, or the user's own words. Short.";
            };
            readonly source: {
                readonly type: "string";
                readonly description: "Where this knowledge comes from when it was not learned in this session, for example chatgpt-memory or a file name.";
            };
            readonly original_date: {
                readonly type: "string";
                readonly description: "When it was first known, if the source says (YYYY-MM-DD).";
            };
            readonly confidence: {
                readonly type: "number";
                readonly description: "Your own confidence in it, 0 to 1.";
            };
            readonly charles_confirmed: {
                readonly type: "boolean";
                readonly description: "Not enough by itself any more: a record is marked confirmed by Charles only with approval_id.";
            };
            readonly approval_id: {
                readonly type: "string";
                readonly description: "An approval Charles granted on the owner page for exactly this action (see owner_approval). The only way anything is recorded as confirmed or decided by him.";
            };
            readonly privacy: {
                readonly type: "string";
                readonly enum: readonly ["general", "business", "personal", "family", "legal", "financial"];
                readonly description: "Who may read it is decided by this class. Use family, legal or financial for anything about his son, the custody case, or money he owes or holds.";
            };
        };
        readonly required: readonly ["finding_type", "text"];
    };
}, {
    readonly name: "cluster_scan";
    readonly description: "Recall with grouped output. Returns results organized into clusters by shared concept neighbors instead of a flat score-sorted list. Use for 'what do I know about X?' queries where structure matters more than rank.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly query: {
                readonly type: "string";
                readonly description: "Natural language query";
            };
            readonly limit: {
                readonly type: "number";
                readonly description: "Max results to cluster (5-15, default 10)";
                readonly minimum: 5;
                readonly maximum: 15;
            };
        };
        readonly required: readonly ["query"];
    };
}, {
    readonly name: "what_is_missing";
    readonly description: "Proactive gap detection. Given the current context, seeds concepts via similarity, then surfaces graph-neighbor concepts (broader/narrower/related_to) NOT in the similarity top-N. Answers 'what might I be forgetting?' — the prospective counterpart to recall's reactive shape.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly context: {
                readonly type: "string";
                readonly description: "Description of the current focus or topic (min 10 chars)";
            };
            readonly seed_limit: {
                readonly type: "number";
                readonly description: "Top-N concept seeds to traverse from (3-10, default 6)";
                readonly minimum: 3;
                readonly maximum: 10;
            };
            readonly gap_limit: {
                readonly type: "number";
                readonly description: "Max gaps to return (5-20, default 10)";
                readonly minimum: 5;
                readonly maximum: 20;
            };
        };
        readonly required: readonly ["context"];
    };
}, {
    readonly name: "supersede";
    readonly description: "Mark a stale belief as superseded by a new understanding. Writes a correction memory and creates supersedes edges to the concept(s) that matched the old belief, decaying their stability so they lose priority in recall. Use when you KNOW a prior belief is wrong.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly old_text: {
                readonly type: "string";
                readonly description: "The stale belief — phrase it similarly to how the concept was originally saved for best match";
            };
            readonly new_text: {
                readonly type: "string";
                readonly description: "The corrected understanding";
            };
            readonly importance: {
                readonly type: "number";
                readonly description: "Importance of the correction memory (1-10, default 9)";
            };
            readonly verified: {
                readonly type: "boolean";
                readonly description: "true only if you checked the new understanding yourself in this session.";
            };
            readonly evidence: {
                readonly type: "string";
                readonly description: "What the correction rests on.";
            };
            readonly charles_confirmed: {
                readonly type: "boolean";
                readonly description: "Not enough by itself any more. A record written by another agent is replaced only with approval_id; without it both are kept and marked disputed.";
            };
            readonly approval_id: {
                readonly type: "string";
                readonly description: "An approval Charles granted on the owner page for exactly this action (see owner_approval). The only way anything is recorded as confirmed or decided by him.";
            };
        };
        readonly required: readonly ["old_text", "new_text"];
    };
}, {
    readonly name: "record_retrieval_feedback";
    readonly description: "Record explicit feedback on a retrieved memory or concept that was injected into context — the highest-signal training data for retrieval. Use when the user reacts to an injected item ('that's wrong/outdated/not helpful', 'that was useful') or when you judge an injected memory was unhelpful or misleading. Signals: 'helpful'/'irrelevant' relabel the ACAN training sample; 'outdated' relabels + decays the item so it loses retrieval priority (follow with supersede for a fix); 'pin' boosts it so it surfaces when relevant. Pass the full record id of the injected item.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly memory_id: {
                readonly type: "string";
                readonly description: "Full record id of the injected memory or concept, e.g. 'memory:abc' or 'concept:xyz' (the id shown in the recalled context).";
            };
            readonly signal: {
                readonly type: "string";
                readonly enum: readonly ["helpful", "irrelevant", "outdated", "pin"];
                readonly description: "helpful = relevant/useful; irrelevant = wrong/not useful; outdated = stale (also decays it; pair with supersede); pin = boost so it surfaces when relevant.";
            };
            readonly reason: {
                readonly type: "string";
                readonly description: "Optional short reason, stored as llm_reason on the training sample.";
            };
        };
        readonly required: readonly ["memory_id", "signal"];
    };
}, {
    readonly name: "create_skill";
    readonly description: "Create a new skill row in the sould DB. Skills are DB-resident vector-indexed procedural knowledge invokable via slash command. The full body is stored in the `skill` table and recallable via recall(scope=\"skills\"). Use this instead of authoring a SKILL.md file on disk.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly name: {
                readonly type: "string";
                readonly description: "Kebab-case skill name (matches the slash command, e.g. 'sould-release')";
            };
            readonly description: {
                readonly type: "string";
                readonly description: "One-line summary used for slash-command suggestion and embedding target. Be specific about when to invoke.";
            };
            readonly body: {
                readonly type: "string";
                readonly description: "Full markdown body of the skill (procedural instructions, steps, examples). Min 20 chars.";
            };
            readonly preconditions: {
                readonly type: "string";
                readonly description: "Optional structured preconditions text.";
            };
            readonly postconditions: {
                readonly type: "string";
                readonly description: "Optional structured postconditions text.";
            };
            readonly steps: {
                readonly type: "array";
                readonly description: "Optional structured step list (strings or {tool, description, argsPattern} objects).";
            };
            readonly surface_at_session_start: {
                readonly type: "boolean";
                readonly description: "Routine flag: inject this skill at SessionStart and on the first prompt, by flag rather than by semantic match (e.g. a morning check).";
            };
            readonly surface_hours: {
                readonly type: "array";
                readonly items: {
                    readonly type: "integer";
                };
                readonly description: "Optional [from, to) local-hour window for the routine flag, e.g. [5, 12] for mornings. Omit for any hour.";
            };
        };
        readonly required: readonly ["name", "description", "body"];
    };
}, {
    readonly name: "get_skill_body";
    readonly description: "Fetch the full body markdown of a skill by name. Called from a 5-line SKILL.md stub to load real instructions, or from any agent that needs procedural detail of a known skill. Returns frontmatter (name + description) followed by the body.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly name: {
                readonly type: "string";
                readonly description: "Skill name (kebab-case, matches the SKILL.md frontmatter `name` field)";
            };
        };
        readonly required: readonly ["name"];
    };
}, {
    readonly name: "update_skill";
    readonly description: "Revise an EXISTING skill in the sould DB (counterpart to create_skill, which rejects name collisions). Patches the provided fields on the skill matched by `name` and RE-EMBEDS so recall(scope=\"skills\") reflects the new content — a raw SurrealQL UPDATE would leave the old embedding stale. `name` identifies the skill and is not changed; provide at least one mutable field.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly name: {
                readonly type: "string";
                readonly description: "Kebab-case name of the EXISTING skill to update (the slash-command name).";
            };
            readonly body: {
                readonly type: "string";
                readonly description: "New full markdown body (min 20 chars). Replaces the existing body.";
            };
            readonly description: {
                readonly type: "string";
                readonly description: "New one-line summary (embedding + slash-command suggestion target).";
            };
            readonly preconditions: {
                readonly type: "string";
                readonly description: "New structured preconditions text.";
            };
            readonly postconditions: {
                readonly type: "string";
                readonly description: "New structured postconditions text.";
            };
            readonly steps: {
                readonly type: "array";
                readonly description: "New structured step list (strings or {tool, description, argsPattern} objects).";
            };
            readonly surface_at_session_start: {
                readonly type: "boolean";
                readonly description: "Routine flag: inject this skill at SessionStart and on the first prompt, by flag rather than by semantic match (e.g. a morning check).";
            };
            readonly surface_hours: {
                readonly type: "array";
                readonly items: {
                    readonly type: "integer";
                };
                readonly description: "Optional [from, to) local-hour window for the routine flag, e.g. [5, 12] for mornings. Omit for any hour.";
            };
        };
        readonly required: readonly ["name"];
    };
}, {
    readonly name: "import_memories";
    readonly description: "Contribute knowledge you already hold about Charles, his projects, preferences, reasoning, business goals and creative direction, so it is not lost when another model takes over. Up to 40 items per call. Each item is stored under your name, marked as imported, with its source, original date, your confidence and whether Charles confirmed it. Imported items are never stored as verified and never replace an existing record: where you disagree with something already here, use supersede and both are kept as a dispute.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly source: {
                readonly type: "string";
                readonly description: "Where this batch comes from, for example chatgpt-memory or chatgpt-export 2026-12. Required unless every item has its own.";
            };
            readonly items: {
                readonly type: "array";
                readonly description: "The items to contribute.";
                readonly items: {
                    readonly type: "object";
                    readonly properties: {
                        readonly text: {
                            readonly type: "string";
                            readonly description: "One piece of knowledge, complete on its own: who or what, the detail, and the date if it matters.";
                        };
                        readonly kind: {
                            readonly type: "string";
                            readonly enum: readonly ["fact", "preference", "decision", "inference", "correction"];
                            readonly description: "fact = something that is so; preference = how he likes things; decision = a choice he made; inference = your own conclusion; correction = something he corrected.";
                        };
                        readonly privacy: {
                            readonly type: "string";
                            readonly enum: readonly ["general", "business", "personal", "family", "legal", "financial"];
                            readonly description: "Required.";
                        };
                        readonly original_date: {
                            readonly type: "string";
                            readonly description: "When it was first known (YYYY-MM-DD), if known.";
                        };
                        readonly confidence: {
                            readonly type: "number";
                            readonly description: "0 to 1.";
                        };
                        readonly charles_confirmed: {
                            readonly type: "boolean";
                            readonly description: "Ignored here: confirm a single memory with record_finding and an approval_id.";
                        };
                        readonly evidence: {
                            readonly type: "string";
                            readonly description: "His words, or what it rests on.";
                        };
                        readonly source: {
                            readonly type: "string";
                            readonly description: "Overrides the batch source for this item.";
                        };
                    };
                    readonly required: readonly ["text", "kind", "privacy"];
                };
            };
        };
        readonly required: readonly ["items"];
    };
}, {
    readonly name: "desk";
    readonly description: "The shared desk between the models that work on this memory (Claude Code and Codex). Leave work for the other agent or pick up what it left: post a task, ask for an independent review of a claim, reply with a verdict, claim a task, close it. A review cannot be agreed by the agent that asked for it, agreement needs evidence of your own check, and after three disputed rounds the item stops and waits for Charles. Check the desk with action=list mine=true when you start work.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["post", "list", "read", "attach", "withdraw", "claim", "reply", "close"];
                readonly description: "post = leave an item; list = see the desk; read = one item with its replies; attach = share memories with the agent an item of yours is addressed to; withdraw = take that sharing back; claim = take a task; reply = answer with a verdict; close = finish it";
            };
            readonly attach: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For post, attach and withdraw. Memory ids to share with the agent the item is addressed to. Only what you may read yourself and what that agent's privacy rules allow. The sharing ends when you withdraw it or the item closes";
            };
            readonly kind: {
                readonly type: "string";
                readonly enum: readonly ["task", "review", "question", "note"];
                readonly description: "For post. review = a claim you want the other agent to check independently";
            };
            readonly title: {
                readonly type: "string";
                readonly description: "For post. One short line";
            };
            readonly body: {
                readonly type: "string";
                readonly description: "For post and reply. For a review: the claim, and where the other agent can check it for itself. Do not include your own answer if you want an independent count.";
            };
            readonly to: {
                readonly type: "string";
                readonly description: "For post. Which agent it is for (claude-code, codex). Leave out for anyone";
            };
            readonly project: {
                readonly type: "string";
                readonly description: "For post. The project this belongs to";
            };
            readonly evidence: {
                readonly type: "string";
                readonly description: "For post and reply. What you checked yourself and what it showed. Required to agree with a review";
            };
            readonly id: {
                readonly type: "string";
                readonly description: "For read, claim, reply, close. The desk item id";
            };
            readonly verdict: {
                readonly type: "string";
                readonly enum: readonly ["agree", "disagree", "changes", "info"];
                readonly description: "For reply. info = a comment that judges nothing";
            };
            readonly status: {
                readonly type: "string";
                readonly description: "For list. open, claimed, agreed, needs_charles, closed or all. Default: everything not closed";
            };
            readonly mine: {
                readonly type: "boolean";
                readonly description: "For list. Only what is waiting on you";
            };
            readonly resolution: {
                readonly type: "string";
                readonly description: "For close. What was done or decided";
            };
            readonly charles_said: {
                readonly type: "string";
                readonly description: "For close. Charles's own words, kept as a note. They do not decide anything by themselves";
            };
            readonly approval_id: {
                readonly type: "string";
                readonly description: "For close. Required to close an item that waits for Charles, or a review nobody else agreed: an approval he granted (owner_approval, kind desk_decision, the same id and resolution)";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "obligation";
    readonly description: "Work that stays owed until a DIFFERENT agent has verified it. Open one for anything Charles or another agent asked to be repaired or done, so it survives a crash, a restart or a change of model. open = record it with the proof that will show it is done; list = what is owed (mine=true for yours); read = one with its history; claim = you (the owner) say it is done, with evidence, and a review goes to the verifier on the desk; verify = you checked another agent's claim yourself; reopen = it regressed or the claim does not hold; drop = it will not be done (needs Charles's approval). The owner can never verify its own claim, and nothing here expires.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["open", "list", "read", "claim", "verify", "reopen", "drop"];
                readonly description: "What to do";
            };
            readonly id: {
                readonly type: "string";
                readonly description: "For read, claim, verify, reopen, drop. The obligation id";
            };
            readonly title: {
                readonly type: "string";
                readonly description: "For open. One short line saying what is owed";
            };
            readonly asked: {
                readonly type: "string";
                readonly description: "For open. What was asked, in the asker's own words where you have them";
            };
            readonly asked_by: {
                readonly type: "string";
                readonly description: "For open. charles or an agent's name. Default: you. Stored as your report, not as proof";
            };
            readonly owner: {
                readonly type: "string";
                readonly description: "For open. The agent that will do it. Default: you";
            };
            readonly evidence_required: {
                readonly type: "string";
                readonly description: "For open. What proof will show it is done: a command and its result, a live page, a count";
            };
            readonly project: {
                readonly type: "string";
                readonly description: "For open. The project this belongs to";
            };
            readonly privacy: {
                readonly type: "string";
                readonly enum: readonly ["general", "business", "personal", "family", "legal", "financial"];
                readonly description: "For open. Default business. The verifier must be allowed to read this class";
            };
            readonly done: {
                readonly type: "string";
                readonly description: "For claim. What was done";
            };
            readonly target: {
                readonly type: "string";
                readonly description: "For claim. Exactly what the claim covers, so the check is made on the same thing: a version, a commit, a page address. The verification has to name it";
            };
            readonly verifier: {
                readonly type: "string";
                readonly description: "For claim. The other agent that will check it (for example astra). Default: whoever asked, when that is an agent";
            };
            readonly claim_id: {
                readonly type: "string";
                readonly description: "For verify. The claim you checked, from reading the obligation";
            };
            readonly evidence: {
                readonly type: "string";
                readonly description: "For claim: what you ran or read and what it showed. For verify: three lines, Checked: ... (naming the claim's target), Expected: ..., Observed: .... For reopen: what you saw that shows it is not done";
            };
            readonly note: {
                readonly type: "string";
                readonly description: "For verify and reopen. Optional comment";
            };
            readonly reason: {
                readonly type: "string";
                readonly description: "For drop. Why it will not be done";
            };
            readonly approval_id: {
                readonly type: "string";
                readonly description: "For drop. An approval Charles granted (owner_approval, kind drop_obligation, the same id, reason and revision)";
            };
            readonly status: {
                readonly type: "string";
                readonly description: "For list. open, reopened, claimed_done, verified, dropped or all. Default: everything still owed";
            };
            readonly mine: {
                readonly type: "boolean";
                readonly description: "For list. Only the ones you own";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "owner_approval";
    readonly description: "Ask Charles to approve one exact action, or see what is waiting. A flag or a quote saying he approved is not an approval: he reads the exact content on the owner page and answers with a passphrase only he has. request = ask (nothing is approved by asking); status = one request; list = requests by status. Kinds: confirm_memory (text), replace_belief (old_text, new_text), privacy_apply (classes), desk_decision (id, resolution). When he has approved, pass the approval_id to the tool that does the action. It fits only the content he approved, and only once.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["request", "status", "list"];
                readonly description: "request, status or list";
            };
            readonly kind: {
                readonly type: "string";
                readonly enum: readonly ["confirm_memory", "replace_belief", "privacy_apply", "desk_decision", "issue_key", "drop_obligation"];
                readonly description: "For request: what he is asked to approve. issue_key = a revocable access key for an outside agent that reads only the memories and desk items named on it";
            };
            readonly name: {
                readonly type: "string";
                readonly description: "For issue_key: a short name for the key";
            };
            readonly agent: {
                readonly type: "string";
                readonly description: "For issue_key: the agent name the key writes under, for example astra";
            };
            readonly memories: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For issue_key: the memory ids the key may read";
            };
            readonly standing: {
                readonly type: "boolean";
                readonly description: "For issue_key: true for a standing key, which can also list, read and reply on desk items addressed to its agent and read the memories attached to them";
            };
            readonly search: {
                readonly type: "boolean";
                readonly description: "For issue_key: true for a searching key, whose recall also searches the memories the owner's access policy lets its agent read (by privacy class). Read-only; no conversation history and nothing unclassified";
            };
            readonly reads: {
                readonly type: "object";
                readonly description: "For issue_key: what the key may search, each part chosen separately: { classes: [privacy classes of memory], unclassified: true|false (memories with no class), history: true|false (conversation turns), knowledge: true|false (concepts, files, reflections, skills) }. A record that mentions a credential is never shown to a key";
            };
            readonly service: {
                readonly type: "string";
                readonly description: "For issue_key with reads: a short plain name for where the agent runs, shown to the owner so he knows where results go, for example \"ChatGPT, run by OpenAI\"";
            };
            readonly writes: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For issue_key: privacy classes the key may save new imported memories in. Must be inside reads.classes. One item per call, 20 a day, 2,000 characters each";
            };
            readonly desk: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For issue_key: the desk item ids the key may list, read and reply on";
            };
            readonly text: {
                readonly type: "string";
                readonly description: "For confirm_memory: the exact memory text";
            };
            readonly old_text: {
                readonly type: "string";
                readonly description: "For replace_belief";
            };
            readonly new_text: {
                readonly type: "string";
                readonly description: "For replace_belief";
            };
            readonly classes: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For privacy_apply";
            };
            readonly id: {
                readonly type: "string";
                readonly description: "For desk_decision: the desk item. For drop_obligation: the obligation. For status: the approval id";
            };
            readonly resolution: {
                readonly type: "string";
                readonly description: "For desk_decision: what closing it will say";
            };
            readonly reason: {
                readonly type: "string";
                readonly description: "For drop_obligation: why it will not be done";
            };
            readonly revision: {
                readonly type: "number";
                readonly description: "For drop_obligation: the obligation's revision now, from reading it";
            };
            readonly note: {
                readonly type: "string";
                readonly description: "For request: one or two sentences on why you are asking. Shown to him as your words";
            };
            readonly status: {
                readonly type: "string";
                readonly description: "For list: pending, granted, denied, used or all. Default pending";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "privacy";
    readonly description: "See and set which privacy class memories carry (general, business, personal, family, legal, financial). An agent outside this machine reads only the classes its policy allows and nothing unclassified. report = counts per class. propose = dry run that suggests a class for every unclassified memory by word rules and shows counts and samples, changing nothing. apply = write the suggested class for the classes named; needs Charles's own words in charles_said. set = put one class on one memory.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["report", "propose", "apply", "set"];
                readonly description: "report, propose (dry run), apply (needs approval_id), or set (one memory)";
            };
            readonly classes: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "For apply: which suggested classes to write, for example [\"business\"]";
            };
            readonly charles_said: {
                readonly type: "string";
                readonly description: "For apply: Charles's own words, kept as a note";
            };
            readonly approval_id: {
                readonly type: "string";
                readonly description: "For apply: an approval he granted (owner_approval, kind privacy_apply, the same classes)";
            };
            readonly id: {
                readonly type: "string";
                readonly description: "For set: the memory id";
            };
            readonly privacy: {
                readonly type: "string";
                readonly enum: readonly ["general", "business", "personal", "family", "legal", "financial"];
                readonly description: "For set: the class";
            };
        };
        readonly required: readonly ["action"];
    };
}, {
    readonly name: "resources";
    readonly description: "Resource accountability. Read what the machine the memory runs on can take (disk, memory, load, and what Sould itself holds), or ask whether a job fits before starting it. Use check before anything that writes a lot: a build, a render, a download, a backup. It measures and reports; it deletes nothing. A server is a different machine and must be read there.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly action: {
                readonly type: "string";
                readonly enum: readonly ["report", "check"];
                readonly description: "report = the machine now; check = does a job writing need_mb at path fit, with a reserve left";
            };
            readonly need_mb: {
                readonly type: "number";
                readonly description: "For check. Megabytes the job will write";
            };
            readonly path: {
                readonly type: "string";
                readonly description: "For check: where the job writes (default: the home folder). For report: an extra path whose disk to include";
            };
        };
        readonly required: readonly ["action"];
    };
}];
/** Map MCP tool name (snake_case, what Claude Code sends) to IPC method name
 *  (dotted camelCase, what the daemon expects). The thin client looks up here
 *  in handleToolCall to translate without runtime case conversion. */
export declare const MCP_TO_IPC_METHOD: Record<string, IpcMethod>;
