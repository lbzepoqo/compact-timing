declare module 'claude-code' {
  interface PluginState {
    // `mark`, `noted`, `nudged`, `resumes`, `fromAgent`, `sessionRecord` and `commitCalls` are kept with the conversation
    // (`lasts: "transcript"`); the others last for the session.
    'compact-timing': {
      // `resume` is absent in a mark stored by a version before 0.9.0; `userSteps` is set only in pointer mode.
      mark: { state: 'busy' | 'boundary'; focus: string; resume?: boolean; userSteps?: string } | null
      noted: boolean
      nudged: boolean
      resumes: number
      fromAgent: boolean
      ownCompact: 'pending' | { skip: string | null; isPointer?: boolean; summaryReason?: string } | null
      pointer: { tokens: number; focus: string; userSteps: string; requests: string; files: string; uncommitted: string; transcriptPath: string; commits: string; forced?: string } | null
      transcriptPath: string
      sessionRecord: { requests: string[]; omittedRequests: number; files: string[]; omittedFiles: number; hostMessage?: string; hostMessages?: number }
      // Pointer mode: the ids of the shell calls whose commit HEAD's reflog shows.
      commitCalls: string[]
      // Dynamic mode: kept with the conversation (`lasts: "transcript"`).
      dynamicState: {
        phase: 'working' | 'debugging'
        recentFailure: boolean
        stretchKeywords: string[]
        pendingTopicShift: { relevance: 'unrelated' | 'summary_only' | 'recent_verbatim' | 'full_verbatim'; isNewTask: boolean; reason: string; at: number } | null
        lastActivityAt: number
        lastJudgeAt: number
        lastJudgeTokens: number
        commitInTurn: boolean
        commitAt?: number
        busySetAt?: number
      }
    }
  }
}
