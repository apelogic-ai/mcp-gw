import type { Hop1Identity } from "../identity/hop1";
import type { OAuthProvider } from "./store";

export type ConnectionPhase =
  | "disconnected"
  | "authorizing"
  | "connected"
  | "renewing"
  | "reauthorization_required"
  | "revocation_pending"
  | "disconnected_with_provider_cleanup_pending"
  | "unavailable";

export type LifecycleErrorCategory =
  | "transient_provider_failure"
  | "invalid_active_credential"
  | "invalid_renewal_credential"
  | "renewal_expired"
  | "authorization_denied"
  | "identity_mismatch"
  | "insufficient_scope"
  | "provider_configuration_error"
  | "malformed_provider_response"
  | "persistence_failure"
  | "generation_conflict";

/** AND of groups, each of which accepts any one provider scope. */
export interface ScopeRequirement {
  allOf: { anyOf: string[] }[];
}

/** Legacy flat scope lists continue to mean AND. */
export type ScopeRequirementInput = string[] | ScopeRequirement;

export type ProviderRevocationResult =
  "revoked" | "already_absent" | "not_supported" | "retryable_failure" | "permanent_failure";

export type RevocationState = "none" | "pending" | "complete" | "permanent_failure";

export type ProviderConnectionAction = "start" | "disconnect";

export interface ProviderConnectionCapabilities {
  interactiveAuthorization: boolean;
  activeCredentialExpiry: boolean;
  automaticRenewal: boolean;
  manualRenewal: boolean;
  rotatingRenewalCredential: boolean;
  providerValidation: boolean;
  providerRevocation: boolean;
  scopeReporting: boolean;
  identityVerification: boolean;
  /** The adapter can resolve an immutable provider account ID for status and rebinding checks. */
  accountIdentityReporting?: boolean;
  /** Omitted/false for providers whose authorization may legitimately issue a static token. */
  authorizationRequiresRenewalCredential?: boolean;
}

/** Secret provider data. Instances must never be logged, audited, or returned by HTTP APIs. */
export interface ProviderCredentialEnvelope {
  activeCredential?: string;
  renewalCredential?: string;
  [providerField: string]: unknown;
}

export interface DecryptedCredentialGeneration {
  provider: OAuthProvider;
  generation: number;
  credential: ProviderCredentialEnvelope;
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  grantedScopes: string[];
}

export interface IssuedCredentialGeneration {
  credential: ProviderCredentialEnvelope;
  displayAccountIdentity: string;
  grantedScopes: string[];
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  validatedAt?: Date;
  providerAccount?: ProviderAccountIdentity;
}

export interface RenewedCredentialGeneration {
  /** Only credential material issued by this renewal response; inherited material is merged later. */
  credential: ProviderCredentialEnvelope;
  grantedScopes?: string[];
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  validatedAt?: Date;
  providerAccount?: ProviderAccountIdentity;
}

export type CredentialGenerationState =
  | "candidate"
  | "active"
  | "cleanup_pending"
  | "cleanup_complete"
  | "cleanup_permanent_failure"
  | "retired";

/** Durable custody record for one provider-issued credential generation. */
export interface CredentialGenerationRecord {
  id: string;
  provider: OAuthProvider;
  hop1Issuer: string;
  hop1Subject: string;
  displayAccountIdentity: string;
  encryptedCredentialEnvelope?: string;
  /** One-release rolling compatibility for generations backfilled from legacy account rows. */
  encryptedLegacyCredential?: string;
  credentialSchemaVersion: number;
  generation: number;
  state: CredentialGenerationState;
  grantedScopes: string[];
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  cleanupAttempts: number;
  nextCleanupAttemptAt?: Date;
  lastCleanupErrorCategory?: LifecycleErrorCategory;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProviderAccountIdentity {
  /** Immutable provider-owned identifier. Serialized as a string even when the provider returns a number. */
  id: string;
  /** Mutable provider login. Display only; never use it for identity matching. */
  login?: string;
}

export interface ValidatedProviderIdentity {
  displayAccountIdentity: string;
  providerAccount?: ProviderAccountIdentity;
}

export interface StartAuthorizationRequest {
  identity: Hop1Identity;
  scopes: string[];
  state: string;
}

export interface AuthorizationContinuation {
  authorizationUrl: string;
}

export interface CompleteAuthorizationRequest {
  code: string;
  expectedPrincipal: Hop1Identity;
  requestedScopes: string[];
}

export interface DownstreamConnectionAdapter {
  readonly providerId: OAuthProvider;
  readonly capabilities: ProviderConnectionCapabilities;
  /**
   * Lifecycle actions this provider supports. Each status offers only the ones that fit the
   * connection state: `start` while not connected, `disconnect` while a credential is held.
   */
  readonly statusActions?: readonly ProviderConnectionAction[];
  hasRequiredScopes?(granted: string[], required: string[]): boolean;
  startAuthorization?(request: StartAuthorizationRequest): Promise<AuthorizationContinuation>;
  completeAuthorization?(
    request: CompleteAuthorizationRequest,
  ): Promise<IssuedCredentialGeneration>;
  renew?(credential: DecryptedCredentialGeneration): Promise<RenewedCredentialGeneration>;
  validateIdentity?(
    credential: DecryptedCredentialGeneration,
    expectedPrincipal: Hop1Identity,
  ): Promise<ValidatedProviderIdentity>;
  revoke?(credential: DecryptedCredentialGeneration): Promise<ProviderRevocationResult>;
}

export class ProviderLifecycleError extends Error {
  constructor(
    message: string,
    public readonly category: LifecycleErrorCategory,
  ) {
    super(message);
    this.name = "ProviderLifecycleError";
  }
}

/** A single tool cannot use this grant; the connection itself may still be healthy. */
export class ProviderToolScopeError extends Error {
  readonly code = "insufficient_scope";
  readonly category = "insufficient_scope";

  constructor() {
    super("This tool requires an additional provider scope");
    this.name = "ProviderToolScopeError";
  }
}

export function lifecycleErrorRequiresReauthorization(error: unknown): boolean {
  if (!(error instanceof ProviderLifecycleError)) return false;
  return (
    error.category === "invalid_active_credential" ||
    error.category === "invalid_renewal_credential" ||
    error.category === "renewal_expired" ||
    error.category === "identity_mismatch" ||
    error.category === "insufficient_scope"
  );
}

export interface ConnectionRecord {
  provider: OAuthProvider;
  hop1Issuer: string;
  hop1Subject: string;
  displayAccountIdentity: string;
  providerAccountId?: string;
  providerAccountLogin?: string;
  encryptedCredentialEnvelope?: string;
  credentialSchemaVersion?: number;
  credentialGenerationId?: string;
  generation: number;
  requiredScopes: string[];
  grantedScopes: string[];
  activeCredentialPresent: boolean;
  renewalCredentialPresent: boolean;
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  lastAuthorizedAt?: Date;
  lastRenewedAt?: Date;
  lastValidatedAt?: Date;
  localDisabledAt?: Date;
  phase: ConnectionPhase;
  revocationState: RevocationState;
  revocationStartedAt?: Date;
  revocationCompletedAt?: Date;
  lifecycleErrorCategory?: LifecycleErrorCategory;
  createdAt: Date;
  updatedAt: Date;
  /** Only for one-release compatibility with old readers and writers. */
  encryptedLegacyCredential: string;
}

/** Encrypted provider credentials that are no longer attached to a connection generation. */
export interface PendingCredentialCleanupRecord {
  id: string;
  provider: OAuthProvider;
  hop1Issuer: string;
  hop1Subject: string;
  displayAccountIdentity: string;
  encryptedCredentialEnvelope: string;
  credentialSchemaVersion: number;
  generation: number;
  grantedScopes: string[];
  activeCredentialExpiresAt?: Date;
  renewalCredentialExpiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConnectionStatusV1 {
  version: "1";
  provider: OAuthProvider;
  phase: ConnectionPhase;
  connected: boolean;
  account?: { displayName: string };
  requiredScopes: string[];
  grantedScopes: string[];
  missingScopes: string[];
  activeCredentialPresent: boolean;
  renewalCredentialPresent: boolean;
  activeCredentialExpiresAt: string | null;
  renewalCredentialExpiresAt: string | null;
  lastAuthorizedAt: string | null;
  lastRenewedAt: string | null;
  lastValidatedAt: string | null;
  statusUpdatedAt: string | null;
  capabilities: ProviderConnectionCapabilities;
  actions?: ProviderConnectionAction[];
  errorCategory?: LifecycleErrorCategory;
}

export interface ConnectionStatusV2 extends Omit<ConnectionStatusV1, "version" | "account"> {
  version: "2";
  provider: OAuthProvider;
  phase: ConnectionPhase;
  connected: boolean;
  account?: {
    provider: OAuthProvider;
    displayName?: string;
    /** Immutable identity key for provider-account matching. */
    id?: string;
    /** Mutable display-only provider login. */
    login?: string;
  };
  requiredScopes: string[];
  grantedScopes: string[];
  missingScopes: string[];
  activeCredentialPresent: boolean;
  renewalCredentialPresent: boolean;
  activeCredentialExpiresAt: string | null;
  renewalCredentialExpiresAt: string | null;
  lastAuthorizedAt: string | null;
  lastRenewedAt: string | null;
  lastValidatedAt: string | null;
  statusUpdatedAt: string | null;
  capabilities: ProviderConnectionCapabilities;
  actions?: ProviderConnectionAction[];
  errorCategory?: LifecycleErrorCategory;
}

export type ConnectionStatus = ConnectionStatusV1 | ConnectionStatusV2;

export interface RefreshConnectionResult {
  result: "refreshed" | "already_fresh" | "refresh_not_supported" | "reauthorization_required";
  status: ConnectionStatusV2;
}
