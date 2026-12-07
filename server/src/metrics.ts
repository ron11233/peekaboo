// Prints metrics as one line of CloudWatch's embedded metric format (EMF) on stdout, in the Peekaboo
// namespace with no dimension. On AWS the awslogs driver sends the line to the service's log group,
// and CloudWatch makes the metrics behind the operator alarms of it (infra/env/alarms.tf). It is
// written raw, not through the Nest logger, whose prefix would break the format.
export function printMetrics(values: Record<string, number>, unit: 'Count' | 'Seconds' = 'Count'): void {
  const line = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        { Namespace: 'Peekaboo', Dimensions: [[]], Metrics: Object.keys(values).map((Name) => ({ Name, Unit: unit })) },
      ],
    },
    ...values,
  };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
