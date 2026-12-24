{{- define "agent.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end }}

{{- define "agent.labels" -}}
app.kubernetes.io/name: agent
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/instance: {{ .Release.Name }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/* The labels every agent pod carries. The NetworkPolicy selects on them. */}}
{{- define "agent.podSelectorLabels" -}}
app.kubernetes.io/name: agent
app.kubernetes.io/component: run
{{- end }}

{{/*
The GitHub organizations the agents work in, as a JSON list of logins in lower case: the chart's
own github.organizations, or the umbrella chart's global one. Empty means one organization, that
of the github.appSecret Secret, and a Job template as it always was. A login names the
organization's Secrets and ConfigMaps, so it is checked here.
*/}}
{{- define "agent.githubOrganizations" -}}
{{- $organizations := .Values.github.organizations | default (dig "github" "organizations" list (.Values.global | default dict)) | default list }}
{{- if not (kindIs "slice" $organizations) }}
{{- fail "github.organizations must be a list of GitHub organization logins" }}
{{- end }}
{{- range $organizations }}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$" (toString .)) }}
{{- fail (printf "github.organizations: '%v' is not a GitHub login in lower case (letters, digits and dashes, at most 39 characters)" .) }}
{{- end }}
{{- end }}
{{- if ne (len $organizations) (len (uniq $organizations)) }}
{{- fail "github.organizations lists an organization twice" }}
{{- end }}
{{- range $organization, $_ := .Values.organizations | default dict }}
{{- if not (has $organization $organizations) }}
{{- fail (printf "organizations.%s: not one of github.organizations. List its login there, in lower case" $organization) }}
{{- end }}
{{- end }}
{{- toJson $organizations }}
{{- end }}

{{/*
What follows the name of what a run reads of its own organization: a dash and the placeholder
whoever starts the run fills in. Empty with one organization. The ConfigMap of an agent type
puts a dot there instead, agent-<type>.<organization>: a type and a login may both have dashes,
and neither a dot, so no two pairs share a name.
*/}}
{{- define "agent.organizationSuffix" -}}
{{- if include "agent.githubOrganizations" . | fromJsonArray }}-__GITHUB_ORG__{{ end }}
{{- end }}

{{/*
One ConfigMap of an agent type: its system prompt, its skills and its MCP servers. ConfigMaps are
flat, so a skill travels as the key skill.<id>.md; the engine turns it back into
skills/<id>/SKILL.md. The MCP servers travel as the key mcp.json.
Takes a dict: root, name, type, systemPrompt, skills, mcpServers.
*/}}
{{- define "agent.typeConfigMap" -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]*$" .type) }}
{{- fail (printf "agents.%s: an agent type is lowercase letters, digits and dashes" .type) }}
{{- end }}
{{- if or .systemPrompt .skills .mcpServers }}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .name }}
  labels:
    {{- include "agent.labels" .root | nindent 4 }}
data:
  {{- with .systemPrompt }}
  system-prompt.md: {{ . | quote }}
  {{- end }}
  {{- with .mcpServers }}
  mcp.json: {{ toJson . | quote }}
  {{- end }}
  {{- range $id, $skill := .skills }}
  {{- if not (regexMatch "^[a-z0-9][a-z0-9._-]*$" $id) }}
  {{- fail (printf "agents.%s.skills.%s: a skill id is lowercase letters, digits, dots and dashes" $.type $id) }}
  {{- end }}
  skill.{{ $id }}.md: {{ $skill | quote }}
  {{- end }}
{{- end }}
{{- end }}
