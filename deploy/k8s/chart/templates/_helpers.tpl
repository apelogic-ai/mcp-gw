{{- define "mcp-gateway.name" -}}
{{- .Chart.Name -}}
{{- end -}}

{{- define "mcp-gateway.hop1IssuersJson" -}}
{{- $profiles := list -}}
{{- range $index, $issuer := . -}}
{{- $profile := dict "name" $issuer.name "issuer" $issuer.issuer "jwksUrl" $issuer.jwksUrl "audiences" $issuer.audiences "allowedAlgorithms" $issuer.allowedAlgorithms "emailClaim" ($issuer.emailClaim | default "email") "subjectClaim" ($issuer.subjectClaim | default "sub") -}}
{{- with $issuer.introspection -}}
{{- $_ := set $profile "introspectionUrl" .url -}}
{{- $_ := set $profile "introspectionClientCredentialEnv" (printf "HOP1_INTROSPECTION_CREDENTIAL_%d" $index) -}}
{{- end -}}
{{- $profiles = append $profiles $profile -}}
{{- end -}}
{{- toJson $profiles -}}
{{- end -}}

{{- define "mcp-gateway.fullname" -}}
{{- default .Release.Name .Values.fullnameOverride -}}
{{- end -}}

{{/* DNS-1035-bounded component name; long fullnames retain a stable identity hash. */}}
{{- define "mcp-gateway.componentName" -}}
{{- $component := .component | toString -}}
{{- $fullname := include "mcp-gateway.fullname" .root -}}
{{- if not (regexMatch "^[a-z]" $fullname) -}}
{{- fail "the MCP-GW fullname must start with an alphabetic character so generated Service names satisfy Kubernetes DNS-1035 validation" -}}
{{- end -}}
{{- $plainName := printf "%s-%s" $fullname $component -}}
{{- if le (len $plainName) 63 -}}
{{- $plainName | trimSuffix "-" -}}
{{- else -}}
{{- $hash := sha256sum $fullname | trunc 8 -}}
{{- $prefixLimit := sub 53 (len $component) | int -}}
{{- if lt $prefixLimit 1 -}}
{{- fail (printf "component name %q is too long for a Kubernetes DNS label" $component) -}}
{{- end -}}
{{- $prefix := $fullname | trunc $prefixLimit | trimSuffix "-" -}}
{{- printf "%s-%s-%s" $prefix $hash $component | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Canonical broker issuer shared by every rendered consumer. */}}
{{- define "mcp-gateway.authorizationBrokerIssuer" -}}
{{- trimSuffix "/" .Values.googleWorkspace.authorizationBroker.issuer -}}
{{- end -}}

{{/* Provider-neutral Service contract for the in-process authorization broker. */}}
{{- define "mcp-gateway.authorizationBrokerServiceName" -}}
{{- include "mcp-gateway.componentName" (dict "root" . "component" "authorization-broker") -}}
{{- end -}}

{{- define "mcp-gateway.authorizationBrokerJwksPath" -}}
{{- $issuerUrl := urlParse (include "mcp-gateway.authorizationBrokerIssuer" .) -}}
{{- $issuerPath := trimSuffix "/" ($issuerUrl.path | default "") -}}
{{- printf "%s/.well-known/jwks.json" $issuerPath -}}
{{- end -}}

{{- define "mcp-gateway.authorizationBrokerInternalJwksUrl" -}}
{{- printf "http://%s:%v%s" (include "mcp-gateway.authorizationBrokerServiceName" .) .Values.googleWorkspace.port (include "mcp-gateway.authorizationBrokerJwksPath" .) -}}
{{- end -}}

{{/* Canonical broker profile appended after every operator-configured issuer. */}}
{{- define "mcp-gateway.authorizationBrokerVerificationProfile" -}}
{{- $profile := dict "name" "mcp-oauth-broker" "issuer" (include "mcp-gateway.authorizationBrokerIssuer" .) "jwksUrl" (include "mcp-gateway.authorizationBrokerInternalJwksUrl" .) "audiences" (list .Values.googleWorkspace.authorizationBroker.resource) "allowedAlgorithms" (list "RS256") "emailClaim" "email" "subjectClaim" "sub" -}}
{{- toJson $profile -}}
{{- end -}}

{{/*
Components whose HOP1_ISSUERS_JSON carries the broker profile, so they fetch the broker JWKS from the
Google Workspace wrapper. Keep in step with every template that includes
mcp-gateway.hop1IssuersWithAuthorizationBrokerJson; agentgateway is admitted separately.
*/}}
{{- define "mcp-gateway.authorizationBrokerVerifierComponents" -}}
{{- $components := list -}}
{{- if .Values.githubWrapper.enabled -}}
{{- $components = append $components "github-wrapper" -}}
{{- end -}}
{{- range .Values.wrappers -}}
{{- if .enabled -}}
{{- $components = append $components (printf "generic-wrapper-%s" .name) -}}
{{- end -}}
{{- end -}}
{{- if and .Values.dbMcp.enabled .Values.dbMcp.wrapper.enabled -}}
{{- $components = append $components "db-mcp" -}}
{{- end -}}
{{- if .Values.governedCli.enabled -}}
{{- $components = append $components "governed-cli" -}}
{{- end -}}
{{- if .Values.remoteShell.enabled -}}
{{- $components = append $components "remote-shell" -}}
{{- end -}}
{{- toJson $components -}}
{{- end -}}

{{- define "mcp-gateway.hop1IssuersWithAuthorizationBrokerJson" -}}
{{- $profiles := include "mcp-gateway.hop1IssuersJson" .Values.hop1.issuers | fromJsonArray -}}
{{- $brokerProfile := include "mcp-gateway.authorizationBrokerVerificationProfile" . | fromJson -}}
{{- toJson (append $profiles $brokerProfile) -}}
{{- end -}}

{{- define "mcp-gateway.labels" -}}
app.kubernetes.io/name: {{ include "mcp-gateway.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "mcp-gateway.selectorLabels" -}}
app.kubernetes.io/name: {{ include "mcp-gateway.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "mcp-gateway.serviceAccountName" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- $values := .values -}}
{{- if $values.serviceAccount.name -}}
{{- $values.serviceAccount.name -}}
{{- else -}}
{{- include "mcp-gateway.componentName" (dict "root" $root "component" $component) -}}
{{- end -}}
{{- end -}}

{{/* Fail unless a loopback HTTP redirect is in the exact form accepted by URL(). */}}
{{- define "mcp-gateway.assertCanonicalLoopbackHttpUrl" -}}
{{- $name := .name -}}
{{- $value := .value -}}
{{- $url := urlParse $value -}}
{{- $authority := $url.host -}}
{{- $port := trimPrefix ":" (regexFind ":[0-9]+$" $authority) -}}
{{- $unsafePath := regexMatch "(?i)http://[^/?#]+(?:/[^?#]*)?(?:/(?:[.]{1,2}|%2e(?:%2e)?)(?:/|$)|%2f|%5c|//)" $value -}}
{{- $unsafeRawCharacters := regexMatch "[^\\x21-\\x7e]|[\\x22\\x3c\\x3e\\x5c\\x5e\\x60\\x7b\\x7d]" $value -}}
{{- if or (ne $url.scheme "http") (not $url.host) $url.userinfo $url.fragment (ne $authority (lower $authority)) (not $url.path) $unsafePath $unsafeRawCharacters (eq $port "80") (and $port (or (gt (len $port) 5) (gt (int $port) 65535) (and (gt (len $port) 1) (hasPrefix "0" $port)))) -}}
{{- fail (printf "%s must be an exact canonical loopback HTTP URL" $name) -}}
{{- end -}}
{{- end -}}

{{- define "mcp-gateway.serviceAccount" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- $values := .values -}}
{{- if $values.serviceAccount.create }}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ include "mcp-gateway.serviceAccountName" (dict "root" $root "component" $component "values" $values) }}
  labels:
    {{- include "mcp-gateway.labels" $root | nindent 4 }}
    app.kubernetes.io/component: {{ $component }}
  {{- with $values.serviceAccount.annotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
---
{{- end }}
{{- end -}}

{{/*
An image reference. What an install sets wins, in this order: its digest, then its tag. With neither, the
image follows the chart's version: by the digest the release wrote for that repository
(releaseImageDigests, in a packaged chart), or else by the chart's appVersion as the tag.
*/}}
{{- define "mcp-gateway.image" -}}
{{- $image := .image -}}
{{- if kindIs "string" $image -}}
{{- $image -}}
{{- else -}}
{{- $repository := required "image.repository is required when a component is enabled" $image.repository -}}
{{- $released := get (.root.Values.releaseImageDigests | default dict) $repository -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $repository $image.digest -}}
{{- else if $image.tag -}}
{{- printf "%s:%s" $repository $image.tag -}}
{{- else if $released -}}
{{- printf "%s@%s" $repository $released -}}
{{- else -}}
{{- printf "%s:%s" $repository .root.Chart.AppVersion -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
A wrappers[] entry's image: its own, or else the shared genericWrapper.image. The shared image defaults to
the released repository at the chart's appVersion, so a chart version bump moves every such wrapper; a
digest written there wins.
*/}}
{{- define "mcp-gateway.genericWrapperImage" -}}
{{- if .wrapper.image -}}
{{- include "mcp-gateway.image" (dict "root" .root "image" .wrapper.image) -}}
{{- else -}}
{{- $shared := (.root.Values.genericWrapper | default dict).image | default dict -}}
{{- if not $shared.repository -}}
{{- fail (printf "wrapper %s sets no image, so genericWrapper.image.repository is required" .wrapper.name) -}}
{{- end -}}
{{- if and $shared.digest (not (regexMatch "^sha256:[a-fA-F0-9]{64}$" $shared.digest)) -}}
{{- fail (printf "wrapper %s sets no image, so genericWrapper.image.digest must be empty or a sha256 digest" .wrapper.name) -}}
{{- end -}}
{{- include "mcp-gateway.image" (dict "root" .root "image" $shared) -}}
{{- end -}}
{{- end -}}

{{- define "mcp-gateway.podScheduling" -}}
{{- with .nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .topologySpreadConstraints }}
topologySpreadConstraints:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "mcp-gateway.probes" -}}
{{- if .probes.liveness.enabled }}
livenessProbe:
  {{- omit .probes.liveness "enabled" | toYaml | nindent 2 }}
{{- end }}
{{- if .probes.readiness.enabled }}
readinessProbe:
  {{- omit .probes.readiness "enabled" | toYaml | nindent 2 }}
{{- end }}
{{- end -}}

{{/* Preserve githubMcp probe controls while checking the loopback-only listener
from inside the upstream container. Kubelet network probes originate outside
the Pod network namespace and cannot reach a 127.0.0.1-bound server. */}}
{{- define "mcp-gateway.githubMcpSidecarProbes" -}}
{{- range $probeName := list "liveness" "readiness" }}
{{- $probe := index $.probes $probeName }}
{{- if $probe.enabled }}
{{ printf "%sProbe:" $probeName }}
  {{- $rendered := omit (deepCopy $probe) "enabled" "httpGet" "tcpSocket" "grpc" }}
  {{- if not (hasKey $probe "exec") }}
  {{- $path := "/mcp" }}
  {{- with $probe.httpGet }}
  {{- $path = default "/mcp" .path }}
  {{- end }}
  {{- $probeUrl := printf "http://127.0.0.1:%v%s" $.port $path }}
  {{- $timeoutMs := mul (int (default 1 $probe.timeoutSeconds)) 900 }}
  {{- $script := printf "const response = await fetch(%s, { signal: AbortSignal.timeout(%d) }); await response.body?.cancel();" (toJson $probeUrl) $timeoutMs }}
  {{- $_ := set $rendered "exec" (dict "command" (list "/opt/mcp-gateway-probe/bun" "-e" $script)) }}
  {{- end }}
  {{- $rendered | toYaml | nindent 2 }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "mcp-gateway.postgresqlCaBundlePath" -}}
{{- printf "%s/ca.crt" (trimSuffix "/" .Values.postgresql.caBundle.mountPath) -}}
{{- end -}}

{{- define "mcp-gateway.postgresqlCaEnv" -}}
{{- if .Values.postgresql.caBundle.enabled }}
- name: POSTGRES_CA_BUNDLE_PATH
  value: {{ include "mcp-gateway.postgresqlCaBundlePath" . | quote }}
{{- end }}
{{- end -}}

{{- define "mcp-gateway.postgresqlCaVolumeMount" -}}
{{- if .Values.postgresql.caBundle.enabled }}
- name: postgresql-ca
  mountPath: {{ .Values.postgresql.caBundle.mountPath | quote }}
  readOnly: true
{{- end }}
{{- end -}}

{{- define "mcp-gateway.postgresqlCaVolume" -}}
{{- if .Values.postgresql.caBundle.enabled }}
- name: postgresql-ca
  projected:
    defaultMode: 0444
    sources:
      {{- if and .Values.postgresql.caBundle.configMapKeyRef.name .Values.postgresql.caBundle.configMapKeyRef.key }}
      - configMap:
          name: {{ .Values.postgresql.caBundle.configMapKeyRef.name }}
          items:
            - key: {{ .Values.postgresql.caBundle.configMapKeyRef.key }}
              path: ca.crt
      {{- else }}
      - secret:
          name: {{ .Values.postgresql.caBundle.secretKeyRef.name }}
          items:
            - key: {{ .Values.postgresql.caBundle.secretKeyRef.key }}
              path: ca.crt
      {{- end }}
{{- end }}
{{- end -}}

{{- define "mcp-gateway.trustBundlePath" -}}
{{- printf "%s/ca-bundle.pem" (trimSuffix "/" .Values.trustBundle.mountPath) -}}
{{- end -}}

{{- define "mcp-gateway.trustBundleVolumeMount" -}}
{{- if .Values.trustBundle.enabled }}
- name: issuer-trust-bundle
  mountPath: {{ .Values.trustBundle.mountPath | quote }}
  readOnly: true
{{- end }}
{{- end -}}

{{- define "mcp-gateway.trustBundleVolume" -}}
{{- if .Values.trustBundle.enabled }}
- name: issuer-trust-bundle
  projected:
    defaultMode: 0444
    sources:
      {{- if and .Values.trustBundle.configMapKeyRef.name .Values.trustBundle.configMapKeyRef.key }}
      - configMap:
          name: {{ .Values.trustBundle.configMapKeyRef.name }}
          items:
            - key: {{ .Values.trustBundle.configMapKeyRef.key }}
              path: ca-bundle.pem
      {{- else }}
      - secret:
          name: {{ .Values.trustBundle.secretKeyRef.name }}
          items:
            - key: {{ .Values.trustBundle.secretKeyRef.key }}
              path: ca-bundle.pem
      {{- end }}
{{- end }}
{{- end -}}

{{/* Fail unless a URL satisfies the public HTTPS rules used by broker runtime config. */}}
{{- define "mcp-gateway.assertPublicHttpsUrl" -}}
{{- $name := .name -}}
{{- $value := .value -}}
{{- $allowQuery := .allowQuery | default false -}}
{{- $allowEmptyPath := .allowEmptyPath | default false -}}
{{- $canonical := .canonical | default false -}}
{{- $routeSafe := .routeSafe | default false -}}
{{- $url := urlParse $value -}}
{{- if or (ne $url.scheme "https") (not $url.host) $url.userinfo $url.fragment (and (not $allowQuery) $url.query) -}}
{{- fail (printf "%s must be a clean public HTTPS URL" $name) -}}
{{- end -}}
{{- $authority := $url.host -}}
{{- $port := trimPrefix ":" (regexFind ":[0-9]+$" $authority) -}}
{{- if and $port (or (gt (len $port) 5) (gt (int $port) 65535) (and (gt (len $port) 1) (hasPrefix "0" $port))) -}}
{{- fail (printf "%s must use a valid canonical port" $name) -}}
{{- end -}}
{{- $unsafePath := regexMatch "(?i)https://[^/?#]+(?:/[^?#]*)?(?:/(?:[.]{1,2}|%2e(?:%2e)?)(?:/|$)|%2f|%5c|//)" $value -}}
{{- $unsafeRawCharacters := regexMatch "[^\\x21-\\x7e]|[\\x22\\x3c\\x3e\\x5c\\x5e\\x60\\x7b\\x7d]" $value -}}
{{- if and $canonical (or (ne $authority (lower $authority)) (eq $port "443") (and (not $allowEmptyPath) (not $url.path)) $unsafePath $unsafeRawCharacters) -}}
{{- fail (printf "%s must be an exact canonical URL" $name) -}}
{{- end -}}
{{- if and $routeSafe (or $port (and (ne $url.path "/") (hasSuffix "/" $value))) -}}
{{- fail (printf "%s must use the canonical public ingress origin and a route-safe path" $name) -}}
{{- end -}}
{{- $hostname := regexReplaceAll ":[0-9]+$" (lower $authority) "" -}}
{{- if or (hasPrefix "[" $hostname) (contains ":" $hostname) -}}
{{- fail (printf "%s must use a public DNS name or IPv4 address" $name) -}}
{{- end -}}
{{- $ipv4 := "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])" -}}
{{- $isIpv4 := regexMatch (printf "^%s\\.%s\\.%s\\.%s$" $ipv4 $ipv4 $ipv4 $ipv4) $hostname -}}
{{- $isDns := regexMatch "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$" $hostname -}}
{{- $ipv4Number := "(0x[0-9a-f]+|[0-9]+)" -}}
{{- $isWhatwgIpv4Spelling := regexMatch (printf "^%s(\\.%s){0,3}$" $ipv4Number $ipv4Number) $hostname -}}
{{- $hasNumericTld := regexMatch (printf "\\.%s$" $ipv4Number) $hostname -}}
{{- $isInvalidNumericHost := and (not $isIpv4) (or $isWhatwgIpv4Spelling $hasNumericTld) -}}
{{- $isPrivateName := or (eq $hostname "localhost") (hasSuffix ".localhost" $hostname) (hasSuffix ".local" $hostname) (hasSuffix ".internal" $hostname) (hasSuffix ".home.arpa" $hostname) -}}
{{- $isPrivateIpv4 := regexMatch "^(0|10|127)\\." $hostname -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^169\\.254\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^172\\.(1[6-9]|2[0-9]|3[01])\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^192\\.0\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^192\\.(31\\.196|52\\.193|88\\.99|175\\.48)\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^192\\.168\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^198\\.(18|19|51\\.100)\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^203\\.0\\.113\\." $hostname) -}}
{{- $isPrivateIpv4 = or $isPrivateIpv4 (regexMatch "^(22[4-9]|23[0-9]|24[0-9]|25[0-5])\\." $hostname) -}}
{{- if or (and (not $isIpv4) (not $isDns)) $isInvalidNumericHost $isPrivateName (and $isIpv4 $isPrivateIpv4) -}}
{{- fail (printf "%s must use a public hostname" $name) -}}
{{- end -}}
{{- end -}}

{{/* Fail unless an address matches node:net isIP plus runtime lowercase/trim normalization. */}}
{{- define "mcp-gateway.assertNormalizedIp" -}}
{{- $name := .name -}}
{{- $address := .value -}}
{{- if or (ne $address (trim $address)) (ne $address (lower $address)) (gt (len $address) 64) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $ipv4 := "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])" -}}
{{- if not (regexMatch (printf "^%s\\.%s\\.%s\\.%s$" $ipv4 $ipv4 $ipv4 $ipv4) $address) -}}
{{- $zoneParts := splitList "%" $address -}}
{{- if or (gt (len $zoneParts) 2) (and (eq (len $zoneParts) 2) (not (regexMatch "^[a-z0-9_.-]+$" (index $zoneParts 1)))) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $base := index $zoneParts 0 -}}
{{- if not (contains ":" $base) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $embeddedGroups := 0 -}}
{{- if contains "." $base -}}
{{- $embedded := regexFind "[0-9.]+$" $base -}}
{{- if not (regexMatch (printf "^%s\\.%s\\.%s\\.%s$" $ipv4 $ipv4 $ipv4 $ipv4) $embedded) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $base = trimSuffix $embedded $base -}}
{{- if and (hasSuffix ":" $base) (not (hasSuffix "::" $base)) -}}
{{- $base = trimSuffix ":" $base -}}
{{- end -}}
{{- $embeddedGroups = 2 -}}
{{- end -}}
{{- $compressed := contains "::" $base -}}
{{- $halves := splitList "::" $base -}}
{{- if gt (len $halves) 2 -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $groups := $embeddedGroups -}}
{{- range $half := $halves -}}
{{- if $half -}}
{{- range $group := splitList ":" $half -}}
{{- if not (regexMatch "^[0-9a-f]{1,4}$" $group) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- $groups = add1 $groups -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if or (and $compressed (ge (int $groups) 8)) (and (not $compressed) (ne (int $groups) 8)) -}}
{{- fail (printf "%s must be an exact normalized IP literal" $name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
