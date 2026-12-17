package store_test

import (
	"strings"
	"testing"

	"github.com/grahamhelton/atel/internal/cost"
	"github.com/grahamhelton/atel/internal/model"
)

func TestOpenCodeActionsPairStartAndEnd(t *testing.T) {
	ctx, _, s := project(t)
	start := actionEvent(t, ctx, s, "opencode", "execution",
		`{"type":"tool_execution_start","toolCallId":"call-1","toolName":"bash","args":{"command":"ls -la"}}`)
	result := actionEvent(t, ctx, s, "opencode", "execution",
		`{"type":"tool_execution_end","toolCallId":"call-1","toolName":"bash","isError":false,"durationMs":12.5,"result":{"output":{"exitCode":0,"output":"file.txt"},"content":[{"type":"text","text":"file.txt"}]}}`)
	actions := actionList(t, ctx, s, model.ActionQuery{Command: "ls -la"})
	if len(actions) != 1 {
		t.Fatalf("expected one opencode action, got %+v", actions)
	}
	action := actions[0]
	if action.ID != start.ID || action.Harness != "opencode" || action.Channel != "opencode" ||
		action.ToolName != "bash" || action.ToolCallID != "call-1" || action.State != "result_observed" {
		t.Fatalf("opencode action: %+v", action)
	}
	if action.Started == nil || action.Started.ID != start.ID || action.Result == nil || action.Result.ID != result.ID {
		t.Fatalf("opencode stage refs: %+v", action)
	}
	if action.ToolError == nil || *action.ToolError || action.ReportedDurationMS == nil || *action.ReportedDurationMS != 12.5 {
		t.Fatalf("opencode result metadata: %+v", action)
	}
	detail, err := s.Action(ctx, action.ID, model.ActionOptions{IncludeInput: true, IncludeOutput: true})
	if err != nil {
		t.Fatal(err)
	}
	if detail.Input == nil || !strings.Contains(string(detail.Input), `"command":"ls -la"`) {
		t.Fatalf("opencode input: %+v", detail.Input)
	}
	if detail.Output == nil || detail.Output.Text == "" {
		t.Fatalf("opencode output: %+v", detail.Output)
	}
}

func TestOpenCodeAssistantMessageYieldsCostTokens(t *testing.T) {
	ctx, _, s := project(t)
	receipt := actionEvent(t, ctx, s, "opencode", "execution",
		`{"type":"message_end","message":{"role":"assistant","provider":"opencode-go","model":"deepseek-v4.1-flash","stopReason":"toolUse","timestamp":1797465867813,"usage":{"input":13781,"output":38,"cacheRead":768,"cacheWrite":0,"reasoning":31,"totalTokens":14587,"cost":{"total":0.0012}}}}`)
	rows, watermark := costRecords(t, ctx, s, cost.Selection{SessionIDs: []string{"execution"}})
	if len(rows) != 1 || watermark != receipt.Sequence {
		t.Fatalf("opencode cost records: %+v watermark=%d", rows, watermark)
	}
	record := rows[0]
	if record.Harness != "opencode" || record.Provider != "opencode-go" ||
		record.Model != "deepseek-v4.1-flash" || record.RequestedModel != "deepseek-v4.1-flash" {
		t.Fatalf("opencode model attribution: %+v", record)
	}
	if record.Usage == nil || record.Usage.Input == nil || *record.Usage.Input != 13781 ||
		record.Usage.Output == nil || *record.Usage.Output != 38 ||
		record.Usage.CacheRead == nil || *record.Usage.CacheRead != 768 ||
		record.Usage.CacheWrite == nil || *record.Usage.CacheWrite != 0 ||
		record.Usage.Reasoning == nil || *record.Usage.Reasoning != 31 {
		t.Fatalf("opencode usage: %+v", record.Usage)
	}
	for _, issue := range []string{"missing_provider", "missing_model", "missing_usage", "unsupported_usage_fields", "unsupported_harness", "served_model_unconfirmed"} {
		if hasCostIssue(record, issue) {
			t.Fatalf("unexpected opencode cost issue %s: %+v", issue, record)
		}
	}
	if !hasCostIssue(record, "uncertain_response_identity") || record.ReportedCost == "" {
		t.Fatalf("opencode evidence should stay explicit: %+v", record)
	}
}
