import type { TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaRegistration } from "@tau/database-replication/registration";

export interface MobileCandidateFixture {
  readonly name: "clean" | "commit" | "before" | "after" | "legacy" | "cancel" | "pause" | "rejoin";
  readonly retired?: { actor: string; digest: string };
  readonly pairing: string;
  readonly incompatiblePolicies?: Readonly<Record<string, TablePolicy>>;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly relayUrl: string;
  readonly relayToken: string;
  readonly resume?: boolean;
}
export interface MobileCandidateResult {
  readonly name: string;
  readonly registration: ReplicaRegistration;
  readonly requested?: ReplicaRegistration;
  readonly raw: readonly [string, string][];
  readonly nativeCommands: readonly string[];
  readonly checkpointReads: number;
  readonly failed?: string;
  readonly fullGateRetained: boolean;
  readonly activeScopePreserved: boolean;
  readonly leaseReleased?: boolean;
}

export interface MobileCandidatePublicationResult {
  readonly database?: string;
  readonly failed?: string;
  readonly commands: readonly string[];
  readonly registration?: ReplicaRegistration;
  readonly activeScopePreserved: boolean;
  readonly fullGateRetained: boolean;
}
declare global {
  interface Window {
    runMobileCandidateBrowser(fixture: MobileCandidateFixture): Promise<MobileCandidateResult>;
    publishMobileCandidateBrowser(
      fixture: MobileCandidateFixture & { readonly fault?: string }
    ): Promise<MobileCandidatePublicationResult>;
  }
}
