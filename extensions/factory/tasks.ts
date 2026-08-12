export interface WorkerTask { issueNumber: number; role: string; branch: string; prompt: string; model: string; skills: string[] }
export interface RunHandle { id: string; backend: string }
export interface RunResult { outcome: string; evidence: string }
