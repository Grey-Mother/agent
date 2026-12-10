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
