export interface GhRepo {
	full_name: string
	default_branch: string
	private: boolean
}

export interface GhRef {
	ref: string
	object: { sha: string, type: string }
}

export interface GhContentFile {
	type: 'file'
	path: string
	sha: string
	size: number
	encoding: string
	content: string
}

export interface GhContentOther {
	type: 'dir' | 'symlink' | 'submodule'
	path: string
	sha: string
}

export type GhContent = GhContentFile | GhContentOther | (GhContentFile | GhContentOther)[]

export interface GhBlob {
	sha: string
	size: number
	encoding: string
	content: string
}

export interface GhTreeEntry {
	path: string
	mode: string
	type: 'blob' | 'tree' | 'commit'
	sha: string
	size?: number
}

export interface GhTree {
	sha: string
	tree: GhTreeEntry[]
	truncated: boolean
}

export interface GhGitCommit {
	sha: string
	tree: { sha: string }
	parents: { sha: string }[]
	message: string
	html_url?: string
}

export interface GhCompare {
	status: 'ahead' | 'behind' | 'diverged' | 'identical'
	ahead_by: number
	behind_by: number
	total_commits: number
	html_url?: string
	merge_base_commit: { sha: string }
	commits: {
		sha: string
		html_url?: string
		commit: { message: string, author?: { name?: string, email?: string, date?: string } }
	}[]
	files?: {
		filename: string
		previous_filename?: string
		status: string
		additions: number
		deletions: number
		changes: number
		sha?: string
		patch?: string
	}[]
}

export interface GhPutContents {
	content: { path: string, sha: string, size: number }
	commit: { sha: string, html_url?: string }
}
