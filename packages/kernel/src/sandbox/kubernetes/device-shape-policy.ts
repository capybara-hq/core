import { type DeviceKubernetesConfig, exclusions } from "./objects.js";

export const shapeName = "capybara-device-shape";
const apiVersion = "admissionregistration.k8s.io/v1";
const metadata = { name: shapeName };
const label = (key: string) => `object.metadata.labels['capybara.dev/${key}']`;
const id = label("device");
const role = label("role");
const base = `'cap-device-' + ${id}`;
const egress = `${role} == 'egress'`;
const pod = "request.resource.resource == 'pods'";
const pvc = "request.resource.resource == 'persistentvolumeclaims'";
const network = "request.resource.resource == 'networkpolicies'";
const selector = (role: string) =>
  `{'matchLabels':{'capybara.dev/device':${id},'capybara.dev/role':'${role}'}}`;
const ports = "[{ 'protocol':'TCP','port':3128 },{ 'protocol':'TCP','port':1080 }]";
function rule(apiGroup: string, resources: string[]) {
  return {
    apiGroups: [apiGroup],
    apiVersions: ["v1"],
    operations: ["CREATE", "UPDATE"],
    resources,
    scope: "Namespaced",
  };
}
/** Shared by chart generation and live attestation. Configuration is serialized as data in CEL. */
export function deviceShapePolicy(config: DeviceKubernetesConfig) {
  const validations: { expression: string; message: string }[] = [];
  function add(message: string, expression: string, when?: string) {
    validations.push({
      message,
      expression: when ? `!(${when}) || (${expression})` : expression,
    });
  }
  const uuid = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";
  add(
    "Device ownership",
    label("owner") +
      " == 'kernel' && " +
      ["device", "deployment", "allocation"]
        .map((k) => `${label(k)}.matches(${uuid})`)
        .join(" && "),
  );
  add(
    "Immutable ownership",
    "request.operation != 'UPDATE' || oldObject.metadata.labels == object.metadata.labels",
  );
  add("No ephemeral containers", "request.subResource != 'ephemeralcontainers'");
  add(
    "Device pod name",
    `${label("generation")}.matches(${uuid}) && ${label("fence")}.matches('^[0-9]+$') && (${egress} ? object.metadata.name == ${base} + '-egress' && ${label("rules")}.matches('^r[A-Za-z0-9_-]{43}r$') : ${role} == 'instance' && object.metadata.name == ${base} + '-g' + ${label("generation")})`,
    pod,
  );
  add(
    "Runtime and identity",
    `has(object.spec.runtimeClassName) && object.spec.runtimeClassName != 'runc' && object.spec.runtimeClassName == params.data.runtimeClass && object.spec.serviceAccountName == params.data.serviceAccount && object.spec.automountServiceAccountToken == false && object.spec.enableServiceLinks == false && object.spec.restartPolicy == 'Never' && object.spec.priorityClassName == 'capybara-device' && object.spec.preemptionPolicy == 'Never' && object.spec.terminationGracePeriodSeconds == 5`,
    pod,
  );
  add(
    "No host namespaces",
    `${["hostPID", "hostIPC", "hostNetwork", "shareProcessNamespace"]
      .map((k) => `(!has(object.spec.${k}) || !object.spec.${k})`)
      .join(" && ")} && !has(object.spec.hostAliases) && !has(object.spec.ephemeralContainers)`,
    pod,
  );
  add(
    "Registry secret",
    "!has(object.spec.imagePullSecrets) || (params.data.imagePullSecret != '' && object.spec.imagePullSecrets.size()==1 && object.spec.imagePullSecrets[0].name==params.data.imagePullSecret)",
    pod,
  );
  add(
    "Device containers",
    `object.spec.containers.size()==1 && (${egress} ? object.spec.containers[0].name=='egress' && !has(object.spec.initContainers) && !has(object.spec.volumes) && object.spec.dnsPolicy=='ClusterFirst' : object.spec.containers[0].name=='device' && object.spec.containers[0].command==['/opt/cap/init'] && object.spec.initContainers.size()==1 && object.spec.initContainers[0].name=='layout' && object.spec.initContainers[0].command==['/opt/cap/supervisor','layout',params.data.agentDigest] && object.spec.dnsPolicy=='None' && object.spec.dnsConfig.nameservers==['127.0.0.1'])`,
    pod,
  );
  for (const field of ["containers", "initContainers"]) {
    const each = (message: string, test: string) =>
      add(
        message,
        `object.spec.${field}.all(c,${test})`,
        field === "containers" ? pod : `${pod} && !(${egress})`,
      );
    each(
      "Container isolation",
      `c.image==(${egress}?params.data.egressImage:params.data.sandboxImage) && c.imagePullPolicy=='IfNotPresent' && !has(c.ports) && !has(c.args) && !has(c.envFrom) && !has(c.volumeDevices) && !has(c.lifecycle) && !has(c.livenessProbe) && !has(c.startupProbe) && !has(c.restartPolicy) && c.resources.requests==c.resources.limits && c.resources.limits.cpu != '' && c.resources.limits.memory != '' && (!has(c.env)||c.env.all(v,!has(v.valueFrom)))`,
    );
    each(
      "Root filesystem and seccomp",
      `!c.securityContext.allowPrivilegeEscalation && c.securityContext.readOnlyRootFilesystem && (!has(c.securityContext.privileged)||!c.securityContext.privileged) && c.securityContext.seccompProfile.type=='RuntimeDefault' && c.securityContext.capabilities.drop==['ALL']`,
    );
    each(
      "User and capabilities",
      `${egress} ? c.securityContext.runAsUser==1000 && c.securityContext.runAsNonRoot && !has(c.securityContext.capabilities.add) && !has(c.volumeMounts) && !has(c.command) && c.readinessProbe.exec.command==['wget','-q','-O','/dev/null','http://127.0.0.1:3128/healthz'] : c.securityContext.runAsUser==0 && c.securityContext.runAsGroup==0 && !c.securityContext.runAsNonRoot && c.securityContext.capabilities.add==['CHOWN','KILL','SETGID','SETUID'] && !has(c.readinessProbe) && c.volumeMounts.all(m,!has(m.subPathExpr) && !has(m.mountPropagation))`,
    );
  }
  const device = `${pod} && !(${egress})`;
  add(
    "Device volumes",
    `object.spec.volumes.size()==4 && object.spec.volumes.all(v,v.name=='fs'?v.persistentVolumeClaim.claimName==${base}:v.name in ['tmp','shm','runcap'] && v.emptyDir.medium=='Memory' && has(v.emptyDir.sizeLimit))`,
    device,
  );
  const temp = "{'name':'tmp','mountPath':'/tmp'},{'name':'runcap','mountPath':'/run/cap'}";
  add(
    "Device mounts",
    `object.spec.containers[0].volumeMounts==[{'name':'fs','mountPath':'/workspace','subPath':'ws'},{'name':'fs','mountPath':'/skills','subPath':'skills','readOnly':true},{'name':'fs','mountPath':'/opt/capybara/skills','subPath':'skills'},{'name':'fs','mountPath':'/var/lib/capybara','subPath':'state'},${temp},{'name':'shm','mountPath':'/dev/shm'}] && object.spec.initContainers[0].volumeMounts==[{'name':'fs','mountPath':'/mnt/fs'},${temp}]`,
    device,
  );
  add(
    "Device claim",
    `object.metadata.name==${base} && ${role}=='filesystem' && object.spec.storageClassName==params.data.storageClass && object.spec.accessModes==['ReadWriteOnce'] && object.spec.volumeMode=='Filesystem' && !has(object.spec.dataSource) && !has(object.spec.dataSourceRef) && !has(object.spec.selector) && (request.operation!='CREATE'||!has(object.spec.volumeName))`,
    pvc,
  );
  const blocks = ["0.0.0.0/0", "::/0"].map((cidr) => ({
    ipBlock: {
      cidr,
      except: exclusions(config).filter((x) => x.includes(":") === cidr.includes(":")),
    },
  }));
  add(
    "Device policy",
    `${role}=='policy' && object.spec.policyTypes==['Ingress','Egress'] && (object.metadata.name==${base} ? object.spec.podSelector==${selector("instance")} && !has(object.spec.ingress) && object.spec.egress==[{'to':[{'podSelector':${selector("egress")}}],'ports':${ports}}] : object.metadata.name==${base}+'-egress' && object.spec.podSelector==${selector("egress")} && object.spec.ingress==[{'from':[{'podSelector':${selector("instance")}}],'ports':${ports}}] && object.spec.egress==[{'to':[{'namespaceSelector':{'matchLabels':{'kubernetes.io/metadata.name':'kube-system'}},'podSelector':{'matchLabels':{'k8s-app':'kube-dns'}}}],'ports':[{'protocol':'TCP','port':53},{'protocol':'UDP','port':53}]},{'to':${JSON.stringify(blocks)}}])`,
    network,
  );
  const policy = {
    apiVersion,
    kind: "ValidatingAdmissionPolicy",
    metadata,
    spec: {
      failurePolicy: "Fail",
      matchConditions: [
        {
          name: "device-objects",
          expression:
            "request.resource.resource != 'networkpolicies' || object.metadata.name != 'default-deny' || object.spec.podSelector != {} || has(object.spec.ingress) || has(object.spec.egress) || object.spec.policyTypes != ['Ingress','Egress']",
        },
      ],
      paramKind: { apiVersion: "v1", kind: "ConfigMap" },
      matchConstraints: {
        matchPolicy: "Equivalent",
        namespaceSelector: {},
        objectSelector: {},
        resourceRules: [
          rule("", ["pods", "pods/ephemeralcontainers", "persistentvolumeclaims"]),
          rule("networking.k8s.io", ["networkpolicies"]),
        ],
      },
      validations,
    },
  };
  const binding = {
    apiVersion,
    kind: "ValidatingAdmissionPolicyBinding",
    metadata,
    spec: {
      policyName: shapeName,
      validationActions: ["Deny"],
      paramRef: { name: shapeName, namespace: config.namespace, parameterNotFoundAction: "Deny" },
      matchResources: {
        matchPolicy: "Equivalent",
        objectSelector: {},
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": config.namespace } },
      },
    },
  };
  return { policy, binding };
}
