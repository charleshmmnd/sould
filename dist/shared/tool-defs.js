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
export const MCP_TOOLS = [
    {
        name: "recall",
        description: "Search the persistent memory graph for past knowledge, concepts, artifacts, skills, and conversation history.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Natural language search query" },
                scope: {
                    type: "string",
                    enum: ["all", "memories", "concepts", "turns", "artifacts", "skills", "reflections"],
                    description: "Narrow search to a specific knowledge type (default: all)",
                },
                limit: {
                    type: "number",
                    description: "Max results to return (1-15, default: 5)",
                    minimum: 1,
                    maximum: 15,
                },
            },
            required: ["query"],
        },
    },
    {
        name: "core_memory",
        description: "Manage always-loaded memory directives. Tier 0 entries appear every turn (identity, rules). Tier 1 entries are session-pinned.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["list", "add", "update", "deactivate"], description: "Operation to perform" },
                tier: { type: "number", enum: [0, 1], description: "Memory tier (0=always, 1=session)" },
                category: { type: "string", enum: ["identity", "rules", "tools", "operations", "general"], description: "Category for the directive" },
                text: { type: "string", description: "Content of the directive (for add/update)" },
                priority: { type: "number", description: "Priority 0-100 (higher = loaded first)" },
                id: { type: "string", description: "Record ID (for update/deactivate)" },
            },
            required: ["action"],
        },
    },
    {
        name: "introspect",
        description: "Inspect the memory database: health status, table counts, record verification, and predefined reports.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["status", "count", "verify", "query", "migrate", "trends", "stats", "soul"], description: "Diagnostic action to perform" },
                table: { type: "string", description: "Table name (for count/verify)" },
                filter: { type: "string", enum: ["active", "inactive", "recent_24h", "with_embedding", "unresolved"], description: "Filter preset (for count)" },
                record_id: { type: "string", description: "Record ID (for verify)" },
            },
            required: ["action"],
        },
    },
    {
        name: "fetch_pending_work",
        description: "Claim the next pending background work item for processing. Returns instructions and data for extraction, reflection, skill, or soul work. Call repeatedly until it returns empty.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "commit_work_results",
        description: "Submit processed results for a pending work item. Persists extracted knowledge, reflections, skills, or soul documents to the memory database.",
        inputSchema: {
            type: "object",
            properties: {
                work_id: { type: "string", description: "The work item ID from fetch_pending_work" },
                results: { type: "object", description: "The extraction results — JSON object or plain text depending on work type" },
            },
            required: ["work_id", "results"],
        },
    },
    {
        name: "create_knowledge_gems",
        description: "Direct-write structured knowledge from an external source (PDF, article, doc) into the memory graph. Each gem becomes a concept; a source artifact is created and linked to every gem via 'derived_from'; cross-link edges between gems are created from the 'links' array. Use for foreground extraction tasks where there is no session transcript for the daemon to chew on.",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string", description: "Source identifier (e.g. file path, URL, doc title)" },
                source_type: { type: "string", description: "Source type (e.g. 'pdf', 'article', 'book')", default: "document" },
                source_description: { type: "string", description: "One-line description of the source" },
                gems: {
                    type: "array",
                    description: "Array of knowledge gems. Each gem is one concept.",
                    items: {
                        type: "object",
                        properties: {
                            name: { type: "string", description: "Short identifier used for cross-link resolution" },
                            content: { type: "string", description: "The actual insight text — this is what gets embedded and stored" },
                            importance: { type: "number", description: "Reserved for future use (concepts do not currently store importance)" },
                        },
                        required: ["name", "content"],
                    },
                },
                links: {
                    type: "array",
                    description: "Cross-link edges between gems. Each link references gems by name.",
                    items: {
                        type: "object",
                        properties: {
                            from: { type: "string", description: "Source gem name" },
                            to: { type: "string", description: "Target gem name" },
                            edge: { type: "string", description: "Relation name: 'broader', 'narrower', or 'related_to'" },
                        },
                        required: ["from", "to", "edge"],
                    },
                },
            },
            required: ["source", "gems"],
        },
    },
    {
        name: "memory_health",
        description: "Substrate self-audit. Returns structured JSON with status (green/yellow/red), connection state, record counts, embedding-gap percentage, pending-work backlog, and diagnostic warnings. Use this to check whether the memory system is healthy before heavy writes or when debugging stale retrievals.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "link_hierarchy",
        description: "Explicitly assert a parent→child concept relationship. Writes broader/narrower edges between the two concepts (creating them via commitKnowledge if they don't exist). Use when you KNOW 'X is a kind of Y' and want to seal the hierarchy rather than hoping embedding-similarity detection finds it.",
        inputSchema: {
            type: "object",
            properties: {
                parent: { type: "string", description: "The broader concept (e.g. 'authentication')" },
                child: { type: "string", description: "The narrower concept (e.g. 'JWT validation')" },
                source: { type: "string", description: "Optional provenance tag" },
            },
            required: ["parent", "child"],
        },
    },
    {
        name: "record_finding",
        description: "Structured save for findings you want to remember permanently. Routes through commitKnowledge so the memory auto-seals about_concept edges. Use when you have a decision, correction, preference, or fact worth preserving across sessions.",
        inputSchema: {
            type: "object",
            properties: {
                finding_type: { type: "string", enum: ["decision", "correction", "preference", "fact", "inference"], description: "decision = choice-with-rationale; correction = user corrected a belief; preference = user workflow signal; fact = technical knowledge" },
                text: { type: "string", description: "The finding itself — specific, standalone, useful when recalled in isolation" },
                why: { type: "string", description: "Optional rationale — appended to text as 'Rationale: ...'" },
                importance: { type: "number", description: "1-10. Defaults to type-appropriate: correction=9, decision=7, preference=7, fact=6" },
                verified: { type: "boolean", description: "true only if you checked this yourself in this session (ran it, read the file, or the user said it). Leave out for anything passed on or inferred: it is stored as assumed." },
                evidence: { type: "string", description: "What the claim rests on: the command and its result, the file, or the user's own words. Short." },
                source: { type: "string", description: "Where this knowledge comes from when it was not learned in this session, for example chatgpt-memory or a file name." },
                original_date: { type: "string", description: "When it was first known, if the source says (YYYY-MM-DD)." },
                confidence: { type: "number", description: "Your own confidence in it, 0 to 1." },
                charles_confirmed: { type: "boolean", description: "Not enough by itself any more: a record is marked confirmed by Charles only with approval_id." },
                approval_id: { type: "string", description: "An approval Charles granted on the owner page for exactly this action (see owner_approval). The only way anything is recorded as confirmed or decided by him." },
                privacy: { type: "string", enum: ["general", "business", "personal", "family", "legal", "financial"], description: "Who may read it is decided by this class. Use family, legal or financial for anything about his son, the custody case, or money he owes or holds." },
            },
            required: ["finding_type", "text"],
        },
    },
    {
        name: "cluster_scan",
        description: "Recall with grouped output. Returns results organized into clusters by shared concept neighbors instead of a flat score-sorted list. Use for 'what do I know about X?' queries where structure matters more than rank.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Natural language query" },
                limit: { type: "number", description: "Max results to cluster (5-15, default 10)", minimum: 5, maximum: 15 },
            },
            required: ["query"],
        },
    },
    {
        name: "what_is_missing",
        description: "Proactive gap detection. Given the current context, seeds concepts via similarity, then surfaces graph-neighbor concepts (broader/narrower/related_to) NOT in the similarity top-N. Answers 'what might I be forgetting?' — the prospective counterpart to recall's reactive shape.",
        inputSchema: {
            type: "object",
            properties: {
                context: { type: "string", description: "Description of the current focus or topic (min 10 chars)" },
                seed_limit: { type: "number", description: "Top-N concept seeds to traverse from (3-10, default 6)", minimum: 3, maximum: 10 },
                gap_limit: { type: "number", description: "Max gaps to return (5-20, default 10)", minimum: 5, maximum: 20 },
            },
            required: ["context"],
        },
    },
    {
        name: "supersede",
        description: "Mark a stale belief as superseded by a new understanding. Writes a correction memory and creates supersedes edges to the concept(s) that matched the old belief, decaying their stability so they lose priority in recall. Use when you KNOW a prior belief is wrong.",
        inputSchema: {
            type: "object",
            properties: {
                old_text: { type: "string", description: "The stale belief — phrase it similarly to how the concept was originally saved for best match" },
                new_text: { type: "string", description: "The corrected understanding" },
                importance: { type: "number", description: "Importance of the correction memory (1-10, default 9)" },
                verified: { type: "boolean", description: "true only if you checked the new understanding yourself in this session." },
                evidence: { type: "string", description: "What the correction rests on." },
                charles_confirmed: { type: "boolean", description: "Not enough by itself any more. A record written by another agent is replaced only with approval_id; without it both are kept and marked disputed." },
                approval_id: { type: "string", description: "An approval Charles granted on the owner page for exactly this action (see owner_approval). The only way anything is recorded as confirmed or decided by him." },
            },
            required: ["old_text", "new_text"],
        },
    },
    {
        name: "record_retrieval_feedback",
        description: "Record explicit feedback on a retrieved memory or concept that was injected into context — the highest-signal training data for retrieval. Use when the user reacts to an injected item ('that's wrong/outdated/not helpful', 'that was useful') or when you judge an injected memory was unhelpful or misleading. Signals: 'helpful'/'irrelevant' relabel the ACAN training sample; 'outdated' relabels + decays the item so it loses retrieval priority (follow with supersede for a fix); 'pin' boosts it so it surfaces when relevant. Pass the full record id of the injected item.",
        inputSchema: {
            type: "object",
            properties: {
                memory_id: { type: "string", description: "Full record id of the injected memory or concept, e.g. 'memory:abc' or 'concept:xyz' (the id shown in the recalled context)." },
                signal: { type: "string", enum: ["helpful", "irrelevant", "outdated", "pin"], description: "helpful = relevant/useful; irrelevant = wrong/not useful; outdated = stale (also decays it; pair with supersede); pin = boost so it surfaces when relevant." },
                reason: { type: "string", description: "Optional short reason, stored as llm_reason on the training sample." },
            },
            required: ["memory_id", "signal"],
        },
    },
    {
        name: "create_skill",
        description: "Create a new skill row in the sould DB. Skills are DB-resident vector-indexed procedural knowledge invokable via slash command. The full body is stored in the `skill` table and recallable via recall(scope=\"skills\"). Use this instead of authoring a SKILL.md file on disk.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Kebab-case skill name (matches the slash command, e.g. 'sould-release')" },
                description: { type: "string", description: "One-line summary used for slash-command suggestion and embedding target. Be specific about when to invoke." },
                body: { type: "string", description: "Full markdown body of the skill (procedural instructions, steps, examples). Min 20 chars." },
                preconditions: { type: "string", description: "Optional structured preconditions text." },
                postconditions: { type: "string", description: "Optional structured postconditions text." },
                steps: { type: "array", description: "Optional structured step list (strings or {tool, description, argsPattern} objects)." },
                surface_at_session_start: { type: "boolean", description: "Routine flag: inject this skill at SessionStart and on the first prompt, by flag rather than by semantic match (e.g. a morning check)." },
                surface_hours: { type: "array", items: { type: "integer" }, description: "Optional [from, to) local-hour window for the routine flag, e.g. [5, 12] for mornings. Omit for any hour." },
            },
            required: ["name", "description", "body"],
        },
    },
    {
        name: "get_skill_body",
        description: "Fetch the full body markdown of a skill by name. Called from a 5-line SKILL.md stub to load real instructions, or from any agent that needs procedural detail of a known skill. Returns frontmatter (name + description) followed by the body.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Skill name (kebab-case, matches the SKILL.md frontmatter `name` field)" },
            },
            required: ["name"],
        },
    },
    {
        name: "update_skill",
        description: "Revise an EXISTING skill in the sould DB (counterpart to create_skill, which rejects name collisions). Patches the provided fields on the skill matched by `name` and RE-EMBEDS so recall(scope=\"skills\") reflects the new content — a raw SurrealQL UPDATE would leave the old embedding stale. `name` identifies the skill and is not changed; provide at least one mutable field.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Kebab-case name of the EXISTING skill to update (the slash-command name)." },
                body: { type: "string", description: "New full markdown body (min 20 chars). Replaces the existing body." },
                description: { type: "string", description: "New one-line summary (embedding + slash-command suggestion target)." },
                preconditions: { type: "string", description: "New structured preconditions text." },
                postconditions: { type: "string", description: "New structured postconditions text." },
                steps: { type: "array", description: "New structured step list (strings or {tool, description, argsPattern} objects)." },
                surface_at_session_start: { type: "boolean", description: "Routine flag: inject this skill at SessionStart and on the first prompt, by flag rather than by semantic match (e.g. a morning check)." },
                surface_hours: { type: "array", items: { type: "integer" }, description: "Optional [from, to) local-hour window for the routine flag, e.g. [5, 12] for mornings. Omit for any hour." },
            },
            required: ["name"],
        },
    },
    {
        name: "import_memories",
        description: "Contribute knowledge you already hold about Charles, his projects, preferences, reasoning, business goals and creative direction, so it is not lost when another model takes over. Up to 40 items per call. Each item is stored under your name, marked as imported, with its source, original date, your confidence and whether Charles confirmed it. Imported items are never stored as verified and never replace an existing record: where you disagree with something already here, use supersede and both are kept as a dispute.",
        inputSchema: {
            type: "object",
            properties: {
                source: { type: "string", description: "Where this batch comes from, for example chatgpt-memory or chatgpt-export 2026-12. Required unless every item has its own." },
                items: {
                    type: "array",
                    description: "The items to contribute.",
                    items: {
                        type: "object",
                        properties: {
                            text: { type: "string", description: "One piece of knowledge, complete on its own: who or what, the detail, and the date if it matters." },
                            kind: { type: "string", enum: ["fact", "preference", "decision", "inference", "correction"], description: "fact = something that is so; preference = how he likes things; decision = a choice he made; inference = your own conclusion; correction = something he corrected." },
                            privacy: { type: "string", enum: ["general", "business", "personal", "family", "legal", "financial"], description: "Required." },
                            original_date: { type: "string", description: "When it was first known (YYYY-MM-DD), if known." },
                            confidence: { type: "number", description: "0 to 1." },
                            charles_confirmed: { type: "boolean", description: "Ignored here: confirm a single memory with record_finding and an approval_id." },
                            evidence: { type: "string", description: "His words, or what it rests on." },
                            source: { type: "string", description: "Overrides the batch source for this item." },
                        },
                        required: ["text", "kind", "privacy"],
                    },
                },
            },
            required: ["items"],
        },
    },
    {
        name: "desk",
        description: "The shared desk between the models that work on this memory (Claude Code and Codex). Leave work for the other agent or pick up what it left: post a task, ask for an independent review of a claim, reply with a verdict, claim a task, close it. A review cannot be agreed by the agent that asked for it, agreement needs evidence of your own check, and after three disputed rounds the item stops and waits for Charles. Check the desk with action=list mine=true when you start work.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["post", "list", "read", "attach", "withdraw", "claim", "reply", "close"], description: "post = leave an item; list = see the desk; read = one item with its replies; attach = share memories with the agent an item of yours is addressed to; withdraw = take that sharing back; claim = take a task; reply = answer with a verdict; close = finish it" },
                attach: { type: "array", items: { type: "string" }, description: "For post, attach and withdraw. Memory ids to share with the agent the item is addressed to. Only what you may read yourself and what that agent's privacy rules allow. The sharing ends when you withdraw it or the item closes" },
                kind: { type: "string", enum: ["task", "review", "question", "note"], description: "For post. review = a claim you want the other agent to check independently" },
                title: { type: "string", description: "For post. One short line" },
                body: { type: "string", description: "For post and reply. For a review: the claim, and where the other agent can check it for itself. Do not include your own answer if you want an independent count." },
                to: { type: "string", description: "For post. Which agent it is for (claude-code, codex). Leave out for anyone" },
                project: { type: "string", description: "For post. The project this belongs to" },
                evidence: { type: "string", description: "For post and reply. What you checked yourself and what it showed. Required to agree with a review" },
                id: { type: "string", description: "For read, claim, reply, close. The desk item id" },
                verdict: { type: "string", enum: ["agree", "disagree", "changes", "info"], description: "For reply. info = a comment that judges nothing" },
                status: { type: "string", description: "For list. open, claimed, agreed, needs_charles, closed or all. Default: everything not closed" },
                mine: { type: "boolean", description: "For list. Only what is waiting on you" },
                resolution: { type: "string", description: "For close. What was done or decided" },
                charles_said: { type: "string", description: "For close. Charles's own words, kept as a note. They do not decide anything by themselves" },
                approval_id: { type: "string", description: "For close. Required to close an item that waits for Charles, or a review nobody else agreed: an approval he granted (owner_approval, kind desk_decision, the same id and resolution)" },
            },
            required: ["action"],
        },
    },
    {
        name: "obligation",
        description: "Work that stays owed until a DIFFERENT agent has verified it. Open one for anything Charles or another agent asked to be repaired or done, so it survives a crash, a restart or a change of model. open = record it with the proof that will show it is done; list = what is owed (mine=true for yours); read = one with its history; claim = you (the owner) say it is done, with evidence, and a review goes to the verifier on the desk; verify = you checked another agent's claim yourself; reopen = it regressed or the claim does not hold; drop = it will not be done (needs Charles's approval). The owner can never verify its own claim, and nothing here expires.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["open", "list", "read", "claim", "verify", "reopen", "drop"], description: "What to do" },
                id: { type: "string", description: "For read, claim, verify, reopen, drop. The obligation id" },
                title: { type: "string", description: "For open. One short line saying what is owed" },
                asked: { type: "string", description: "For open. What was asked, in the asker's own words where you have them" },
                asked_by: { type: "string", description: "For open. charles or an agent's name. Default: you. Stored as your report, not as proof" },
                owner: { type: "string", description: "For open. The agent that will do it. Default: you" },
                evidence_required: { type: "string", description: "For open. What proof will show it is done: a command and its result, a live page, a count" },
                project: { type: "string", description: "For open. The project this belongs to" },
                privacy: { type: "string", enum: ["general", "business", "personal", "family", "legal", "financial"], description: "For open. Default business. The verifier must be allowed to read this class" },
                done: { type: "string", description: "For claim. What was done" },
                target: { type: "string", description: "For claim. Exactly what the claim covers, so the check is made on the same thing: a version, a commit, a page address. The verification has to name it" },
                verifier: { type: "string", description: "For claim. The other agent that will check it (for example astra). Default: whoever asked, when that is an agent" },
                claim_id: { type: "string", description: "For verify. The claim you checked, from reading the obligation" },
                evidence: { type: "string", description: "For claim: what you ran or read and what it showed. For verify: three lines, Checked: ... (naming the claim's target), Expected: ..., Observed: .... For reopen: what you saw that shows it is not done" },
                note: { type: "string", description: "For verify and reopen. Optional comment" },
                reason: { type: "string", description: "For drop. Why it will not be done" },
                approval_id: { type: "string", description: "For drop. An approval Charles granted (owner_approval, kind drop_obligation, the same id, reason and revision)" },
                status: { type: "string", description: "For list. open, reopened, claimed_done, verified, dropped or all. Default: everything still owed" },
                mine: { type: "boolean", description: "For list. Only the ones you own" },
            },
            required: ["action"],
        },
    },
    {
        name: "owner_approval",
        description: "Ask Charles to approve one exact action, or see what is waiting. A flag or a quote saying he approved is not an approval: he reads the exact content on the owner page and answers with a passphrase only he has. request = ask (nothing is approved by asking); status = one request; list = requests by status. Kinds: confirm_memory (text), replace_belief (old_text, new_text), privacy_apply (classes), desk_decision (id, resolution). When he has approved, pass the approval_id to the tool that does the action. It fits only the content he approved, and only once.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["request", "status", "list"], description: "request, status or list" },
                kind: { type: "string", enum: ["confirm_memory", "replace_belief", "privacy_apply", "desk_decision", "issue_key", "drop_obligation"], description: "For request: what he is asked to approve. issue_key = a revocable access key for an outside agent that reads only the memories and desk items named on it" },
                name: { type: "string", description: "For issue_key: a short name for the key" },
                agent: { type: "string", description: "For issue_key: the agent name the key writes under, for example astra" },
                memories: { type: "array", items: { type: "string" }, description: "For issue_key: the memory ids the key may read" },
                standing: { type: "boolean", description: "For issue_key: true for a standing key, which can also list, read and reply on desk items addressed to its agent and read the memories attached to them" },
                search: { type: "boolean", description: "For issue_key: true for a searching key, whose recall also searches the memories the owner's access policy lets its agent read (by privacy class). Read-only; no conversation history and nothing unclassified" },
                reads: { type: "object", description: "For issue_key: what the key may search, each part chosen separately: { classes: [privacy classes of memory], unclassified: true|false (memories with no class), history: true|false (conversation turns), knowledge: true|false (concepts, files, reflections, skills) }. A record that mentions a credential is never shown to a key" },
                service: { type: "string", description: "For issue_key with reads: a short plain name for where the agent runs, shown to the owner so he knows where results go, for example \"ChatGPT, run by OpenAI\"" },
                writes: { type: "array", items: { type: "string" }, description: "For issue_key: privacy classes the key may save new imported memories in. Must be inside reads.classes. One item per call, 20 a day, 2,000 characters each" },
                desk: { type: "array", items: { type: "string" }, description: "For issue_key: the desk item ids the key may list, read and reply on" },
                text: { type: "string", description: "For confirm_memory: the exact memory text" },
                old_text: { type: "string", description: "For replace_belief" },
                new_text: { type: "string", description: "For replace_belief" },
                classes: { type: "array", items: { type: "string" }, description: "For privacy_apply" },
                id: { type: "string", description: "For desk_decision: the desk item. For drop_obligation: the obligation. For status: the approval id" },
                resolution: { type: "string", description: "For desk_decision: what closing it will say" },
                reason: { type: "string", description: "For drop_obligation: why it will not be done" },
                revision: { type: "number", description: "For drop_obligation: the obligation's revision now, from reading it" },
                note: { type: "string", description: "For request: one or two sentences on why you are asking. Shown to him as your words" },
                status: { type: "string", description: "For list: pending, granted, denied, used or all. Default pending" },
            },
            required: ["action"],
        },
    },
    {
        name: "privacy",
        description: "See and set which privacy class memories carry (general, business, personal, family, legal, financial). An agent outside this machine reads only the classes its policy allows and nothing unclassified. report = counts per class. propose = dry run that suggests a class for every unclassified memory by word rules and shows counts and samples, changing nothing. apply = write the suggested class for the classes named; needs Charles's own words in charles_said. set = put one class on one memory.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["report", "propose", "apply", "set"], description: "report, propose (dry run), apply (needs approval_id), or set (one memory)" },
                classes: { type: "array", items: { type: "string" }, description: "For apply: which suggested classes to write, for example [\"business\"]" },
                charles_said: { type: "string", description: "For apply: Charles's own words, kept as a note" },
                approval_id: { type: "string", description: "For apply: an approval he granted (owner_approval, kind privacy_apply, the same classes)" },
                id: { type: "string", description: "For set: the memory id" },
                privacy: { type: "string", enum: ["general", "business", "personal", "family", "legal", "financial"], description: "For set: the class" },
            },
            required: ["action"],
        },
    },
    {
        name: "resources",
        description: "Resource accountability. Read what the machine the memory runs on can take (disk, memory, load, and what Sould itself holds), or ask whether a job fits before starting it. Use check before anything that writes a lot: a build, a render, a download, a backup. It measures and reports; it deletes nothing. A server is a different machine and must be read there.",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["report", "check"], description: "report = the machine now; check = does a job writing need_mb at path fit, with a reserve left" },
                need_mb: { type: "number", description: "For check. Megabytes the job will write" },
                path: { type: "string", description: "For check: where the job writes (default: the home folder). For report: an extra path whose disk to include" },
            },
            required: ["action"],
        },
    },
];
/** Map MCP tool name (snake_case, what Claude Code sends) to IPC method name
 *  (dotted camelCase, what the daemon expects). The thin client looks up here
 *  in handleToolCall to translate without runtime case conversion. */
export const MCP_TO_IPC_METHOD = {
    recall: "tool.recall",
    core_memory: "tool.coreMemory",
    introspect: "tool.introspect",
    fetch_pending_work: "tool.fetchPendingWork",
    commit_work_results: "tool.commitWorkResults",
    create_knowledge_gems: "tool.createKnowledgeGems",
    memory_health: "tool.memoryHealth",
    link_hierarchy: "tool.linkHierarchy",
    record_finding: "tool.recordFinding",
    cluster_scan: "tool.clusterScan",
    what_is_missing: "tool.whatIsMissing",
    supersede: "tool.supersede",
    record_retrieval_feedback: "tool.recordRetrievalFeedback",
    create_skill: "tool.createSkill",
    get_skill_body: "tool.getSkillBody",
    update_skill: "tool.updateSkill",
    desk: "tool.desk",
    obligation: "tool.obligation",
    import_memories: "tool.importMemories",
    resources: "tool.resources",
    privacy: "tool.privacy",
    owner_approval: "tool.ownerApproval",
};
