export type WorkspaceRole = 'VIEWER' | 'OPERATOR' | 'ADMIN';

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserSummary {
  id: string;
  email: string;
  fullName: string;
  isActive: boolean;
  createdAt: string;
}

export interface WorkspaceMember {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: string;
}

export interface AuthSessionPayload {
  sessionId: string;
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  issuedAt: number; // Unix timestamp ms
  expiresAt: number; // Unix timestamp ms
}

export interface AuthSession {
  id: string;
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
}

export interface LoginResult {
  token: string;
  user: UserSummary;
  workspace: Workspace;
  role: WorkspaceRole;
  expiresAt: string;
}
