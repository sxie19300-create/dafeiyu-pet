// Electron 进程树资源口径采集（薄壳封装 PureMetricsCollector，SPEC 17 章）。

import { app } from 'electron'
import {
  DEFAULT_METRICS_OPTIONS,
  PureMetricsCollector,
  type MetricsOptions,
  type MetricsSummary,
  type RawProcessMetric,
} from './metrics-core.js'

export { DEFAULT_METRICS_OPTIONS, type MetricsOptions, type MetricsSummary }

export class MetricsCollector extends PureMetricsCollector {
  constructor(options: MetricsOptions = DEFAULT_METRICS_OPTIONS) {
    super(() => app.getAppMetrics() as unknown as readonly RawProcessMetric[], options)
  }
}
