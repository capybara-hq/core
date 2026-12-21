import { z } from "zod";

/**
 * Hand-written types for the fields the kernel writes and reads, nothing generated. Manifests
 * (what the kernel sends) are plain interfaces; responses are parsed with the schemas below,
 * which check the fields the kernel reads. Pod, admission policy and binding specs preserve all
 * fields at every depth for exact comparisons (device addendum §§4.1, 5.2). A response that does not
 * match is refused (`malformed`), never passed on half-read.
 */

// --- shared ---

export interface OwnerReference {
  apiVersion: string;
  kind: string;
  name: string;
  uid: string;
  controller?: boolean | undefined;
  blockOwnerDeletion?: boolean | undefined;
}

/** What the kernel sends; a read object's metadata fits too (its extra fields are ignored). */
export interface ObjectMetaInput {
  name: string;
  labels?: Record<string, string> | undefined;
  annotations?: Record<string, string> | undefined;
  ownerReferences?: OwnerReference[] | undefined;
  /** Only for an update: the version it replaces (optimistic concurrency). */
  resourceVersion?: string | undefined;
}

const labels = z.record(z.string(), z.string());

const ownerReferenceSchema = z.object({
  apiVersion: z.string(),
  kind: z.string(),
  name: z.string(),
  uid: z.string(),
  controller: z.boolean().optional(),
  blockOwnerDeletion: z.boolean().optional(),
});

export const objectMetaSchema = z.object({
  name: z.string().min(1),
  namespace: z.string().optional(),
  uid: z.string().min(1),
  resourceVersion: z.string().min(1),
  creationTimestamp: z.string().nullish(),
  deletionTimestamp: z.string().nullish(),
  labels: labels.optional(),
  annotations: labels.optional(),
  ownerReferences: z.array(ownerReferenceSchema).optional(),
});
export type ObjectMeta = z.infer<typeof objectMetaSchema>;

export const listMetaSchema = z.object({
  resourceVersion: z.string().min(1),
  continue: z.string().max(16384).optional(),
});

export interface ObjectList<T> {
  metadata: { resourceVersion: string; continue?: string | undefined };
  items: T[];
}

// --- pods ---

export interface ResourceRequirements {
  requests?: Record<string, string>;
  limits?: Record<string, string>;
}

export interface SecurityContext {
  runAsNonRoot?: boolean;
  runAsUser?: number;
  runAsGroup?: number;
  fsGroup?: number;
  allowPrivilegeEscalation?: boolean;
  readOnlyRootFilesystem?: boolean;
  capabilities?: { drop?: string[]; add?: string[] };
  seccompProfile?: { type: "RuntimeDefault" | "Localhost"; localhostProfile?: string };
}

export interface VolumeMount {
  name: string;
  mountPath: string;
  readOnly?: boolean;
  subPath?: string;
}

export interface ContainerManifest {
  name: string;
  image: string;
  imagePullPolicy?: "IfNotPresent" | "Always" | "Never";
  command?: string[];
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  workingDir?: string;
  resources?: ResourceRequirements;
  securityContext?: SecurityContext;
  volumeMounts?: VolumeMount[];
  ports?: Array<{ containerPort: number; protocol?: "TCP" | "UDP"; name?: string }>;
  stdin?: boolean;
  tty?: boolean;
}

export interface VolumeManifest {
  name: string;
  emptyDir?: { medium?: "" | "Memory"; sizeLimit?: string };
  persistentVolumeClaim?: { claimName: string; readOnly?: boolean };
  projected?: {
    defaultMode?: number;
    sources: Array<{
      serviceAccountToken?: { audience: string; expirationSeconds: number; path: string };
    }>;
  };
}

export interface PodSpecManifest {
  containers: ContainerManifest[];
  initContainers?: ContainerManifest[];
  volumes?: VolumeManifest[];
  runtimeClassName?: string;
  priorityClassName?: string;
  restartPolicy?: "Never" | "OnFailure" | "Always";
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
  enableServiceLinks?: boolean;
  hostNetwork?: boolean;
  hostPID?: boolean;
  hostIPC?: boolean;
  shareProcessNamespace?: boolean;
  hostname?: string;
  dnsPolicy?: "None" | "Default" | "ClusterFirst";
  dnsConfig?: { nameservers?: string[]; searches?: string[] };
  terminationGracePeriodSeconds?: number;
  activeDeadlineSeconds?: number;
  securityContext?: SecurityContext;
  imagePullSecrets?: Array<{ name: string }>;
  nodeSelector?: Record<string, string>;
  tolerations?: Array<{
    key?: string;
    operator?: "Exists" | "Equal";
    value?: string;
    effect?: string;
  }>;
}

export interface PodManifest {
  metadata: ObjectMetaInput;
  spec: PodSpecManifest;
}

const containerStateSchema = z.object({
  waiting: z.object({ reason: z.string().optional(), message: z.string().optional() }).optional(),
  running: z.object({ startedAt: z.string().nullish() }).optional(),
  terminated: z
    .object({
      exitCode: z.number().int(),
      reason: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const containerStatusSchema = z.object({
  name: z.string(),
  image: z.string().optional(),
  imageID: z.string().optional(),
  ready: z.boolean().optional(),
  restartCount: z.number().int().optional(),
  state: containerStateSchema.optional(),
});

export const podSchema = z.object({
  metadata: objectMetaSchema,
  spec: z.looseObject({
    nodeName: z.string().optional(),
    runtimeClassName: z.string().optional(),
    priorityClassName: z.string().optional(),
    serviceAccountName: z.string().optional(),
    containers: z.array(z.looseObject({ name: z.string(), image: z.string() })),
    initContainers: z.array(z.looseObject({ name: z.string(), image: z.string() })).optional(),
  }),
  status: z
    .object({
      phase: z.enum(["Pending", "Running", "Succeeded", "Failed", "Unknown"]).optional(),
      reason: z.string().optional(),
      message: z.string().optional(),
      podIP: z.string().optional(),
      conditions: z
        .array(
          z.object({
            type: z.string(),
            status: z.string(),
            reason: z.string().optional(),
            message: z.string().optional(),
          }),
        )
        .optional(),
      containerStatuses: z.array(containerStatusSchema).optional(),
      initContainerStatuses: z.array(containerStatusSchema).optional(),
    })
    .optional(),
});
export type Pod = z.infer<typeof podSchema>;

// --- leases (coordination.k8s.io/v1) ---

/** Nullable as the API server returns them, so a read Lease can be sent back as is. */
export interface LeaseSpec {
  holderIdentity?: string | null | undefined;
  leaseDurationSeconds?: number | null | undefined;
  acquireTime?: string | null | undefined;
  renewTime?: string | null | undefined;
  leaseTransitions?: number | null | undefined;
}

export interface LeaseManifest {
  metadata: ObjectMetaInput;
  spec: LeaseSpec;
}

export const leaseSchema = z.object({
  metadata: objectMetaSchema,
  spec: z
    .object({
      holderIdentity: z.string().nullish(),
      leaseDurationSeconds: z.number().int().nullish(),
      acquireTime: z.string().nullish(),
      renewTime: z.string().nullish(),
      leaseTransitions: z.number().int().nullish(),
    })
    .optional()
    .default({}),
});
export type Lease = z.infer<typeof leaseSchema>;

// --- persistent volume claims ---

export interface PersistentVolumeClaimManifest {
  metadata: ObjectMetaInput;
  spec: {
    accessModes: Array<"ReadWriteOnce" | "ReadWriteOncePod" | "ReadOnlyMany" | "ReadWriteMany">;
    storageClassName?: string;
    volumeMode?: "Filesystem" | "Block";
    resources: { requests: { storage: string } };
  };
}

export const persistentVolumeClaimSchema = z.object({
  metadata: objectMetaSchema,
  spec: z.looseObject({
    accessModes: z.array(z.string()).optional(),
    storageClassName: z.string().nullish(),
    volumeName: z.string().optional(),
    resources: z.object({ requests: z.record(z.string(), z.string()).optional() }).optional(),
  }),
  status: z
    .object({
      phase: z.enum(["Pending", "Bound", "Lost"]).optional(),
      capacity: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
export type PersistentVolumeClaim = z.infer<typeof persistentVolumeClaimSchema>;

// --- network policies (networking.k8s.io/v1) ---

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{
    key: string;
    operator: "In" | "NotIn" | "Exists" | "DoesNotExist";
    values?: string[];
  }>;
}

export interface NetworkPolicyPeer {
  podSelector?: LabelSelector;
  namespaceSelector?: LabelSelector;
  ipBlock?: { cidr: string; except?: string[] };
}

export interface NetworkPolicyPort {
  protocol?: "TCP" | "UDP" | "SCTP";
  port?: number | string;
  endPort?: number;
}

export interface NetworkPolicyManifest {
  metadata: ObjectMetaInput;
  spec: {
    podSelector: LabelSelector;
    policyTypes: Array<"Ingress" | "Egress">;
    ingress?: Array<{ from?: NetworkPolicyPeer[]; ports?: NetworkPolicyPort[] }>;
    egress?: Array<{ to?: NetworkPolicyPeer[]; ports?: NetworkPolicyPort[] }>;
  };
}

export const configMapSchema = z.object({
  metadata: objectMetaSchema,
  data: z.record(z.string(), z.string()),
});
export const networkPolicySchema = z.object({
  metadata: objectMetaSchema,
  spec: z.looseObject({
    ingress: z.array(z.looseObject({})).optional(),
    egress: z.array(z.looseObject({})).optional(),
    podSelector: z.object({}).loose(),
    policyTypes: z.array(z.enum(["Ingress", "Egress"])).optional(),
  }),
});
export type NetworkPolicy = z.infer<typeof networkPolicySchema>;

// --- resource quotas ---

export const resourceQuotaSchema = z.object({
  metadata: objectMetaSchema,
  spec: z.object({ hard: z.record(z.string(), z.string()).optional() }).optional(),
  status: z
    .object({
      hard: z.record(z.string(), z.string()).optional(),
      used: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});
export type ResourceQuota = z.infer<typeof resourceQuotaSchema>;

// --- reviews ---

export interface TokenReviewSpec {
  token: string;
  audiences?: string[];
}

export const tokenReviewStatusSchema = z.object({
  authenticated: z.boolean().optional().default(false),
  user: z
    .object({
      username: z.string().optional(),
      uid: z.string().optional(),
      groups: z.array(z.string()).optional(),
      extra: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  audiences: z.array(z.string()).optional(),
  error: z.string().optional(),
});
export type TokenReviewStatus = z.infer<typeof tokenReviewStatusSchema>;

export const tokenReviewSchema = z.object({
  kind: z.literal("TokenReview"),
  status: tokenReviewStatusSchema,
});

export interface ResourceAttributes {
  namespace?: string;
  verb: string;
  group?: string;
  resource: string;
  subresource?: string;
  name?: string;
}

export const accessReviewStatusSchema = z.object({
  allowed: z.boolean(),
  denied: z.boolean().optional(),
  reason: z.string().optional(),
  evaluationError: z.string().optional(),
});
export type AccessReviewStatus = z.infer<typeof accessReviewStatusSchema>;

export const accessReviewSchema = z.object({
  kind: z.literal("SelfSubjectAccessReview"),
  status: accessReviewStatusSchema,
});

// --- cluster-scoped reads by name (readiness checks, cluster identity; never list or watch) ---

/** Metadata of a cluster-scoped object: no namespace. */
const clusterMetaSchema = objectMetaSchema.omit({ namespace: true });

const tolerationSchema = z.looseObject({
  tolerationSeconds: z.number().int().optional(),
  key: z.string().optional(),
  operator: z.string().optional(),
  value: z.string().optional(),
  effect: z.string().optional(),
});

/** `node.k8s.io/v1` RuntimeClass: the handler says which runtime the class runs pods in. */
export const runtimeClassSchema = z.object({
  metadata: clusterMetaSchema,
  handler: z.string().min(1),
  scheduling: z
    .object({
      nodeSelector: z.record(z.string(), z.string()).optional(),
      tolerations: z.array(tolerationSchema).max(64).optional(),
    })
    .nullish(),
  overhead: z.object({ podFixed: z.record(z.string(), z.string()).optional() }).nullish(),
});
export type RuntimeClass = z.infer<typeof runtimeClassSchema>;

export const namespaceSchema = z.object({
  metadata: clusterMetaSchema,
  status: z.object({ phase: z.enum(["Active", "Terminating"]).optional() }).optional(),
});
export type Namespace = z.infer<typeof namespaceSchema>;

const labelSelectorSchema = z.looseObject({
  matchLabels: z.record(z.string(), z.string()).optional(),
  matchExpressions: z
    .array(
      z.looseObject({
        key: z.string(),
        operator: z.string(),
        values: z.array(z.string()).max(256).optional(),
      }),
    )
    .max(64)
    .optional(),
});

/**
 * `admissionregistration.k8s.io/v1` ValidatingAdmissionPolicy, as far as the `admission_policy`
 * readiness check (§5.11) reads it: it exists, fails closed and has validations. The CEL itself
 * is not interpreted here (the dry-run probes prove it holds); expressions are read as strings.
 */
export const validatingAdmissionPolicySchema = z.object({
  metadata: clusterMetaSchema,
  spec: z.looseObject({
    failurePolicy: z.enum(["Fail", "Ignore"]).optional(),
    paramKind: z.looseObject({ apiVersion: z.string(), kind: z.string() }).nullish(),
    matchConstraints: z
      .looseObject({
        resourceRules: z
          .array(
            z.looseObject({
              apiGroups: z.array(z.string()).optional(),
              apiVersions: z.array(z.string()).optional(),
              operations: z.array(z.string()).optional(),
              resources: z.array(z.string()).optional(),
            }),
          )
          .max(64)
          .optional(),
        namespaceSelector: labelSelectorSchema.nullish(),
      })
      .nullish(),
    validations: z
      .array(
        z.looseObject({
          expression: z.string(),
          message: z.string().optional(),
          messageExpression: z.string().optional(),
          reason: z.string().optional(),
        }),
      )
      .max(256)
      .optional(),
  }),
});
export type ValidatingAdmissionPolicy = z.infer<typeof validatingAdmissionPolicySchema>;

/**
 * `admissionregistration.k8s.io/v1` ValidatingAdmissionPolicyBinding: which policy it binds, with
 * which actions (readiness needs `Deny`), to which namespaces and with which parameters.
 */
export const validatingAdmissionPolicyBindingSchema = z.object({
  metadata: clusterMetaSchema,
  spec: z.looseObject({
    policyName: z.string().min(1),
    validationActions: z.array(z.enum(["Deny", "Warn", "Audit"])).min(1),
    paramRef: z
      .looseObject({
        name: z.string().optional(),
        namespace: z.string().optional(),
        parameterNotFoundAction: z.enum(["Allow", "Deny"]).optional(),
      })
      .nullish(),
    matchResources: z
      .looseObject({
        namespaceSelector: labelSelectorSchema.nullish(),
        objectSelector: labelSelectorSchema.nullish(),
      })
      .nullish(),
  }),
});
export type ValidatingAdmissionPolicyBinding = z.infer<
  typeof validatingAdmissionPolicyBindingSchema
>;
