{{/*
The Job template: one agent run = one Job with two containers.
  prepare (init) -> holds the GitHub App key. Mints the short-lived GitHub tokens this run
                    needs, clones repositories, writes the organization context.
  agent  (main)  -> OpenCode. Holds only the short-lived token, the LLM gateway key, the tokens
                    of the MCP servers you added (run.agent.extraEnv, and with several
                    organizations the run's own organization's Secret) and what it gets from forge:
                    the tokens of the MCP servers saved there and, for a run on an AI plan, the
                    token of that plan.

Whoever starts a run fills in the placeholders and creates the Job:
  __RUN_ID__      the Job's name. Lowercase letters, digits, dashes; at most 63 characters.
  __AGENT_TYPE__  plan, code, review, or one you added.
  __MODEL__       a model name the LLM gateway offers.
  __TICKET_ID__   the ticket the run belongs to, or nothing.
  __RUN_CODE__    what forge swaps for the token of an AI plan, or nothing.
  __MCP_CODE__    what forge swaps for the run's MCP servers and their tokens, or nothing.
  __GITHUB_ORG__  only with several organizations (github.organizations): the login, in lower
                  case, of the one the run's ticket belongs to. It is always written after a
                  name the chart fixes, and in the agent type's ConfigMap after the type and a
                  dot, so a run can mount its own organization's GitHub App, docs, MCP servers
                  and tokens, and nothing else of the namespace.
Everything else is filled in here, by Helm, when the chart is installed.
*/}}
{{- define "agent.job" -}}
{{- $organization := include "agent.organizationSuffix" . -}}
apiVersion: batch/v1
kind: Job
metadata:
  name: __RUN_ID__
  labels:
    {{- include "agent.podSelectorLabels" . | nindent 4 }}
    agent-type: __AGENT_TYPE__
    run-id: __RUN_ID__
    {{- if $organization }}
    github-org: "__GITHUB_ORG__"    # quoted: a login may be 123 or true
    {{- end }}
  annotations:
    ticket-id: "__TICKET_ID__"
spec:
  backoffLimit: 0                 # never retry a run automatically
  activeDeadlineSeconds: {{ .Values.run.activeDeadlineSeconds }}
  ttlSecondsAfterFinished: {{ .Values.run.ttlSecondsAfterFinished }}
  template:
    metadata:
      labels:
        {{- include "agent.podSelectorLabels" . | nindent 8 }}
        agent-type: __AGENT_TYPE__
        run-id: __RUN_ID__
        {{- if $organization }}
        github-org: "__GITHUB_ORG__"
        {{- end }}
        {{- with .Values.run.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      annotations:
        ticket-id: "__TICKET_ID__"
        {{- with .Values.run.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
    spec:
      restartPolicy: Never
      # Fixed, not a value: on SIGTERM the agent needs up to 32 s to stop OpenCode, 60 s to save the
      # work and 5 s to report, and it always exits by 98 s. A shorter period would cut that off.
      terminationGracePeriodSeconds: 120
      automountServiceAccountToken: false   # the agent gets no Kubernetes API access
      enableServiceLinks: false
      {{- with .Values.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile: { type: RuntimeDefault }
      {{- with .Values.run.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with .Values.run.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with .Values.run.affinity }}
      affinity:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      volumes:
        - name: workspace               # repositories + _context/ _input/ _output/
          emptyDir: { sizeLimit: {{ .Values.run.workspaceSize }} }
        - name: out                     # the agent container's events, logs, output.json
          emptyDir: { sizeLimit: 1Gi }
        - name: meta                    # written by prepare; read-only for the agent
          emptyDir: { sizeLimit: 16Mi }
        - name: github-token            # the short-lived token: prepare writes it, the agent reads it
          emptyDir: { medium: Memory, sizeLimit: 1Mi }
        - name: github-app              # the GitHub App key: prepare only
          secret: { secretName: {{ .Values.github.appSecret }}{{ $organization }}, defaultMode: 0440 }
        - name: config                  # this agent type's system prompt, skills and MCP servers
          configMap: { name: agent-__AGENT_TYPE__{{ if $organization }}.__GITHUB_ORG__{{ end }}, optional: true }
        - name: context                 # organization docs
          configMap: { name: org-context{{ $organization }}, optional: true }
        - name: input                   # runs started by hand: the task and, without forge, the previous agent's output
          configMap: { name: __RUN_ID__-input, optional: true }

      initContainers:
        - name: prepare
          image: {{ include "agent.image" . }}
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          command: ["node", "/opt/agent/src/prepare.js"]
          env:
            - { name: AGENT_TYPE, value: "__AGENT_TYPE__" }
            - { name: RUN_ID, value: "__RUN_ID__" }
            - { name: TICKET_ID, value: "__TICKET_ID__" }
            {{- if $organization }}
            - { name: GITHUB_ORG, value: "__GITHUB_ORG__" }
            {{- end }}
            - { name: GITHUB_HOST, value: {{ .Values.github.host | quote }} }
            {{- with .Values.github.apiUrl }}
            - { name: GITHUB_API_URL, value: {{ . | quote }} }
            {{- end }}
            - { name: FORGE_API_URL, value: {{ .Values.forge.url | quote }} }
          volumeMounts:
            - { name: workspace, mountPath: /workspace }
            - { name: meta, mountPath: /meta }
            - { name: github-token, mountPath: /secrets/github }
            - { name: github-app, mountPath: /secrets/github-app, readOnly: true }
            - { name: context, mountPath: /context, readOnly: true }
            - { name: input, mountPath: /input, readOnly: true }
          resources:
            {{- toYaml .Values.run.prepare.resources | nindent 12 }}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: { drop: [ALL] }

      containers:
        - name: agent
          image: {{ include "agent.image" . }}
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          command: ["node", "/opt/agent/src/run.js"]
          env:
            - { name: AGENT_TYPE, value: "__AGENT_TYPE__" }
            - { name: RUN_ID, value: "__RUN_ID__" }
            - { name: TICKET_ID, value: "__TICKET_ID__" }
            - { name: GITHUB_HOST, value: {{ .Values.github.host | quote }} }
            {{- with .Values.github.apiUrl }}
            - { name: GITHUB_API_URL, value: {{ . | quote }} }
            {{- end }}
            - { name: GIT_AUTHOR_NAME, value: {{ .Values.github.authorName | quote }} }
            - { name: GIT_AUTHOR_EMAIL, value: {{ .Values.github.authorEmail | quote }} }
            - { name: LLM_BASE_URL, value: {{ .Values.llm.baseUrl | quote }} }
            - { name: LLM_MODEL, value: "__MODEL__" }
            {{- if not (has .Values.llm.api (list "auto" "openai" "anthropic")) }}
            {{- fail (printf "llm.api: '%v' is not one of auto, openai, anthropic" .Values.llm.api) }}
            {{- end }}
            - { name: LLM_API, value: {{ .Values.llm.api | quote }} }
            {{- if .Values.llm.modelOptions }}
            - { name: LLM_MODEL_OPTIONS, value: {{ .Values.llm.modelOptions | toJson | quote }} }
            {{- end }}
            - name: LLM_API_KEY
              valueFrom: { secretKeyRef: { name: {{ .Values.llm.keySecret.name }}, key: {{ .Values.llm.keySecret.key }} } }
            - { name: RUN_CODE, value: "__RUN_CODE__" }
            - { name: MCP_CODE, value: "__MCP_CODE__" }
            - { name: AGENT_TIMEOUT, value: {{ .Values.run.timeoutSeconds | quote }} }
            - { name: FORGE_API_URL, value: {{ .Values.forge.url | quote }} }
            {{- with .Values.run.agent.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          {{- if $organization }}
          # The tokens of the organization's own MCP servers: every key of its Secret, when it has
          # one. A variable set above wins over a key of the same name.
          envFrom:
            - secretRef: { name: {{ .Values.run.agent.organizationEnvSecret }}{{ $organization }}, optional: true }
          {{- end }}
          volumeMounts:
            - { name: workspace, mountPath: /workspace }
            - { name: out, mountPath: /out }
            - { name: meta, mountPath: /meta, readOnly: true }
            - { name: github-token, mountPath: /secrets/github, readOnly: true }
            - { name: config, mountPath: /config, readOnly: true }
          resources:
            {{- toYaml .Values.run.agent.resources | nindent 12 }}
          securityContext:
            allowPrivilegeEscalation: false
            capabilities: { drop: [ALL] }
{{- end }}
