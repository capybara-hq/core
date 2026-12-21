{{/* Names and labels */}}
{{- define "capybara.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{- define "capybara.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "capybara.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Selector labels of one component: (dict "root" $ "component" "api") */}}
{{- define "capybara.selectorLabels" -}}
app.kubernetes.io/name: {{ include "capybara.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "capybara.labels" -}}
{{ include "capybara.selectorLabels" . }}
helm.sh/chart: {{ include "capybara.chart" .root }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/part-of: capybara
{{- end -}}

{{/* The kernel's own labels without a component, for objects shared by the roles. */}}
{{- define "capybara.commonLabels" -}}
app.kubernetes.io/name: {{ include "capybara.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
helm.sh/chart: {{ include "capybara.chart" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: capybara
{{- end -}}

{{- define "capybara.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}{{ include "capybara.fullname" . }}{{- else -}}default{{- end -}}
{{- end -}}

{{/* Image reference by digest: (dict "root" $ "image" "api"). Fails unless the digest is sha256:<64 hex>. */}}
{{- define "capybara.image" -}}
{{- $img := index .root.Values.images .image -}}
{{- if not $img.repository -}}{{- fail (printf "images.%s.repository is required" .image) -}}{{- end -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" (toString $img.digest)) -}}
{{- fail (printf "images.%s.digest must be sha256: followed by 64 lowercase hex characters (got %q); images are pinned by digest, never by tag" .image (toString $img.digest)) -}}
{{- end -}}
{{- printf "%s@%s" $img.repository $img.digest -}}
{{- end -}}

{{/* Replicas the role starts with, and the least it can have (PDB decisions). */}}
{{- define "capybara.minReplicas" -}}
{{- $cfg := .cfg -}}
{{- if and $cfg.autoscaling $cfg.autoscaling.enabled -}}{{ $cfg.autoscaling.minReplicas }}{{- else -}}{{ $cfg.replicas }}{{- end -}}
{{- end -}}

{{/* Render-time checks that a combination of values is unsafe or dead. */}}
{{- define "capybara.validate" -}}
{{- $ing := .Values.ingress -}}
{{- $np := .Values.networkPolicy -}}
{{- if and $ing.enabled $ing.extensionRoutes.enabled -}}
{{- $tp := toString .Values.api.trustProxy -}}
{{- if or (eq $tp "1") (eq $tp "true") (regexMatch "^[0-9]+$" $tp) -}}
{{- fail "ingress.extensionRoutes is enabled: api.trustProxy must list the ingress controller's pod CIDR together with the web pods' (comma-separated addresses / CIDRs), never a hop count or true" -}}
{{- end -}}
{{- if and $np.enabled (not $np.api.extraFrom) -}}
{{- fail "ingress.extensionRoutes is enabled but networkPolicy.api.extraFrom is empty: the api policy would admit only web pods; add the ingress controller as a peer" -}}
{{- end -}}
{{- end -}}
{{- if and $ing.enabled $ing.webhooks.enabled $np.enabled (not $np.gateway.ingressFrom) -}}
{{- fail "ingress.webhooks is enabled but networkPolicy.gateway.ingressFrom is empty: the gateway policy would admit only web and gateway pods; add the ingress controller as a peer" -}}
{{- end -}}
{{- end -}}

{{/* The kernel's YAML config (non-secret). http.publicUrl etc. come from top-level values. */}}
{{- define "capybara.config" -}}
{{- $base := dict "http" (dict "publicUrl" (required "publicUrl is required (the origin browsers use, e.g. https://capybara.example.com)" .Values.publicUrl)) "auth" (dict "cookieSecure" .Values.cookieSecure) -}}
{{- if .Values.deploymentId -}}{{- $_ := set $base "deployment" (dict "id" .Values.deploymentId) -}}{{- end -}}
{{- $config := mustMergeOverwrite $base (deepCopy .Values.config) -}}
{{- if .Values.isolation.enabled -}}
{{- $iso := dict "backend" "kubernetes" "image" .Values.isolation.image "kubernetes" .Values.isolation.kubernetes -}}
{{- $_ := set $config "extensionHost" (set (default dict $config.extensionHost) "isolation" $iso) -}}
{{- $_ := set $config "deployment" (dict "id" .Values.deploymentId) -}}
{{- if .Values.devices.enabled -}}
{{- $_ := set $config "devices" (set (default dict $config.devices) "kubernetes" .Values.devices.kubernetes) -}}
{{- end -}}
{{- end -}}
{{- toYaml $config -}}
{{- end -}}

{{- define "capybara.configMapData" -}}
config.yaml: |
{{ include "capybara.config" . | indent 2 }}
{{- end -}}

{{/*
Secrets read from mounted files. One list of every candidate entry:
  file     name under /etc/capybara/secrets
  env      the *_FILE variable ("" for none: the file is passed as a flag)
  ref      {existingSecret, key}
  roles    which workloads mount it; "migrate" is the migrations Job
  required fail when the Secret name is empty
*/}}
{{- define "capybara.secretCatalog" -}}
{{- $s := .Values.secrets -}}
{{- $kernel := list "api" "worker" "gateway" "migrate" -}}
{{- $list := list
  (dict "file" "master-key" "env" "CAPYBARA_MASTER_KEY_FILE" "ref" $s.masterKey "roles" $kernel "required" true "what" "secrets.masterKey")
  (dict "file" "db-url" "env" "CAPYBARA_DB__URL_FILE" "ref" $s.dbUrl "roles" $kernel "required" true "what" "secrets.dbUrl")
  (dict "file" "db-provisioner-url" "env" "CAPYBARA_DB__PROVISIONER_URL_FILE" "ref" $s.dbProvisionerUrl "roles" (list "worker" "migrate") "required" true "what" "secrets.dbProvisionerUrl")
  (dict "file" "redis-url" "env" "CAPYBARA_REDIS__URL_FILE" "ref" $s.redisUrl "roles" $kernel "required" true "what" "secrets.redisUrl")
  (dict "file" "db-migration-url" "env" "CAPYBARA_DB__MIGRATION_URL_FILE" "ref" $s.dbMigrationUrl "roles" (list "migrate") "required" false "what" "secrets.dbMigrationUrl")
  (dict "file" "setup-token" "env" "CAPYBARA_AUTH__SETUP_TOKEN_FILE" "ref" $s.setupToken "roles" (list "api") "required" false "what" "secrets.setupToken")
  (dict "file" "engine-guard-caller-secret" "env" "CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET_FILE" "ref" $s.engineGuardCallerSecret "roles" (list "api" "worker" "gateway") "required" false "what" "secrets.engineGuardCallerSecret")
-}}
{{- if and .Values.migrations.enabled .Values.migrations.admin.enabled -}}
{{- $list = append $list (dict "file" "admin-password" "env" "" "ref" .Values.migrations.admin.passwordSecret "roles" (list "migrate") "required" true "what" "migrations.admin.passwordSecret") -}}
{{- end -}}
{{- range $e := $s.extra -}}
{{- $list = append $list (dict "file" $e.name "env" (printf "%s_FILE" $e.env) "ref" (dict "existingSecret" $e.existingSecret "key" $e.key) "roles" (default $kernel $e.roles) "required" true "what" (printf "secrets.extra[%s]" $e.name)) -}}
{{- end -}}
{{- range $e := $s.extensionEnv -}}
{{- $list = append $list (dict "file" $e.name "env" (printf "%s_FILE" $e.name) "ref" $e "roles" (default $kernel $e.roles) "required" true "what" $e.name) -}}
{{- end -}}
{{- $seen := dict -}}
{{- range $e := $list -}}
{{- if hasKey $seen $e.file -}}{{- fail (printf "secret file name %q is used twice (secrets.extra[].name must differ from the built-in names master-key, db-url, db-provisioner-url, redis-url, db-migration-url, setup-token, engine-guard-caller-secret, admin-password and from each other)" $e.file) -}}{{- end -}}
{{- $_ := set $seen $e.file true -}}
{{- end -}}
{{- toYaml $list -}}
{{- end -}}

{{/* The entries one role mounts: (dict "root" $ "role" "api"). Required entries without a Secret fail. */}}
{{- define "capybara.secretEntries" -}}
{{- $role := .role -}}
{{- $out := list -}}
{{- range $e := (include "capybara.secretCatalog" .root | fromYamlArray) -}}
{{- if has $role $e.roles -}}
{{- if $e.ref.existingSecret -}}
{{- $out = append $out $e -}}
{{- else if $e.required -}}
{{- fail (printf "%s.existingSecret is required: name an existing Secret (see docker/helm/test/README.md for examples)" $e.what) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- toYaml $out -}}
{{- end -}}

{{/* Environment of one workload: config file, *_FILE variables, extension credential refs. */}}
{{- define "capybara.kernelEnv" -}}
{{- if .root.Values.isolation.enabled -}}
- name: CAPYBARA_DEPLOYMENT__ID
  value: {{ .root.Values.deploymentId | quote }}
- name: CAPYBARA_EXTENSION_HOST__ISOLATION__KUBERNETES__POD_IP
  valueFrom: { fieldRef: { fieldPath: status.podIP } }
{{ end -}}
- name: CAPYBARA_CONFIG_FILE
  value: /etc/capybara/config/config.yaml
{{- range $e := (include "capybara.secretEntries" . | fromYamlArray) }}
{{- if $e.env }}
- name: {{ $e.env }}
  value: {{ printf "/etc/capybara/secrets/%s" $e.file | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* Projected volume with only the secret files one role needs, 0440 for the pod's fsGroup. */}}
{{- define "capybara.secretVolume" -}}
{{- $entries := include "capybara.secretEntries" . | fromYamlArray -}}
- name: secrets
  projected:
    defaultMode: 0440
    sources:
{{- range $e := $entries }}
      - secret:
          name: {{ $e.ref.existingSecret }}
          items:
            - key: {{ $e.ref.key }}
              path: {{ $e.file }}
{{- end }}
{{- end -}}

{{/* The PostgreSQL CA bundle (not a secret), mounted for sslrootcert=/etc/capybara/tls/postgres/<key>. */}}
{{- define "capybara.caVolume" -}}
{{- $ca := .Values.postgresCA -}}
{{- if or $ca.existingConfigMap $ca.existingSecret }}
- name: postgres-ca
  {{- if $ca.existingConfigMap }}
  configMap:
    name: {{ $ca.existingConfigMap }}
    items:
      - { key: {{ $ca.key }}, path: {{ $ca.key }} }
  {{- else }}
  secret:
    secretName: {{ $ca.existingSecret }}
    items:
      - { key: {{ $ca.key }}, path: {{ $ca.key }} }
  {{- end }}
{{- end }}
{{- end -}}

{{- define "capybara.caMount" -}}
{{- $ca := .Values.postgresCA -}}
{{- if or $ca.existingConfigMap $ca.existingSecret }}
- { name: postgres-ca, mountPath: /etc/capybara/tls/postgres, readOnly: true }
{{- end }}
{{- end -}}
