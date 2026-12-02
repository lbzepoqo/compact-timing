declare module 'claude-code' {
  interface PluginState {
    // `mark`, `noted`, `nudged`, `resumes` and `fromAgent` are kept with the conversation (`lasts: "transcript"`); the others last
    // for the session.
    'compact-timing-code-mode': {
      mark: { state: 'busy' | 'boundary'; focus: string; resume?: boolean; userSteps?: string } | null
      noted: boolean
      nudged: boolean
      resumes: number
      fromAgent: boolean
      ownCompact: 'pending' | { skip: string | null; isPointer?: boolean; summaryReason?: string } | null
      // The shell commands of the main conversation's commit calls whose result has not come yet, by call id.
      commands: Record<string, { tool: string; command: string }>
      // The main conversation's newest step with Code Mode scripts that may commit: when it started (0 for none), as a
      // commit they made is checked in HEAD's reflog from then, and whether they got their one reminder.
      script: { startedAt: number; reminded: boolean }
      // Calls that may run the mark skill, oldest first, with the subagent's id: the skill's hook has none of its own.
      markCalls: { agentId?: string; args?: string; id?: string; isScript?: true }[]
      // Dynamic mode: kept with the conversation (`lasts: "transcript"`).
      dynamicState: {
        phase: 'idle' | 'working' | 'debugging' | 'waiting' | 'boundary'
        recentFailure: boolean
        lastSplit: { messageIndex: number; tokensAtSplit: number; kind: 'commit' | 'topic_shift' | 'judge' | 'mark'; summary: string; at: number; anchorText?: string } | null
        stretchKeywords: string[]
        pendingTopicShift: { relevance: 'unrelated' | 'summary_only' | 'recent_verbatim' | 'full_verbatim'; isNewTask: boolean; reason: string; at: number } | null
        lastActivityAt: number
        lastJudgeAt: number
        lastJudgeTokens: number
        turnsSinceCompact: number
        commitInTurn: boolean
        busySetAt?: number
      }
      // Dynamic mode: pending partial compaction specification for one `/compact` run.
      pendingPartial: { splitMessageIndex?: number; keepLastUserTurns?: number; anchorText?: string; reason: string; tokens: number; skipOnMissingSplit?: boolean; forceSummary?: boolean } | null
    }
  }
}
