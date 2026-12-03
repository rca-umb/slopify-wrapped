const number = value => new Intl.NumberFormat('en-US').format(value);

export function render(summary) {
  const lines = [
    '', `  S L O P I F Y   W R A P P E D   /   ${summary.year}`,
    '  Your AI coding year, in numbers.', '',
    `  ${number(summary.totalTokens)} TOKENS`,
    `  ${number(summary.sessions)} sessions · ${number(summary.events)} usage records · ${summary.timezone}`, '',
  ];
  if (!summary.events && !summary.toolCalls) {
    lines.push('  No usage found for this year.', '  Try another --year, select your log directories, or run: slopify demo', '');
    return lines.join('\n');
  }
  if (summary.events) {
    lines.push('  YOUR AGENTS');
    for (const agent of summary.agents.slice(0, 3)) lines.push(`    ${agent.name.padEnd(22)} ${number(agent.tokens)}`);
    lines.push('', '  YOUR MODELS');
    for (const model of summary.models.slice(0, 5)) lines.push(`    ${model.name.padEnd(30)} ${number(model.tokens)}`);
  }
  if (summary.toolCalls) {
    lines.push('', `  ${number(summary.toolCalls)} RECORDED TOOL CALLS · ${number(summary.mcpCalls)} MCP calls`, '', '  TOOLS BY AGENT');
    for (const agent of summary.toolsByAgent) lines.push(`    ${agent.name.padEnd(22)} ${number(agent.calls)}`);
    lines.push('', '  YOUR TOOLS');
    for (const tool of summary.tools.slice(0, 5)) lines.push(`    ${tool.name.padEnd(30)} ${number(tool.calls)}`);
  } else lines.push('', '  No tool calls found in available logs.');
  lines.push('', `  Cache reads: ${number(summary.tokens.cacheRead)} · cache writes: ${number(summary.tokens.cacheWrite)}`,
    `  Weekend tokens: ${number(summary.weekendTokens)} · weekdays: ${number(summary.weekdayTokens)}`,
    ...(summary.busiestDay ? [`  Busiest day: ${summary.busiestDay.name} · ${number(summary.busiestDay.tokens)} tokens`] : []),
    '  Tool counts cover available JSONL call records.', '',
    '  API-price estimates and share-card images are coming next.',
    '  Local only. No telemetry. No chats in your export.', '');
  return lines.join('\n');
}
