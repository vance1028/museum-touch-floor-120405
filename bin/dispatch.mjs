#!/usr/bin/env node
// 展项调度服务命令行：
//   node bin/dispatch.mjs analyze [--site site] [--json]
//   node bin/dispatch.mjs plan    [--site site] [--now 24000] [--json]
//   node bin/dispatch.mjs demo    [--site site]
//   node bin/dispatch.mjs serve   [--port 8787] [--site site]

import { resolve, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { buildDayModel } from '../src/pipeline.mjs';
import { runDemo } from '../scripts/demo-day.mjs';
import { serveApi } from '../src/server.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultSiteDir = resolve(repoRoot, 'site');

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) { opts[key] = next; i += 1; }
      else opts[key] = true;
    }
  }
  return opts;
}

function printDiagnosis(model) {
  const { service } = model;
  console.log('═══ 触觉展台当日事实辨别 ═══');
  for (const c of service.meterAnalysis.conclusions) console.log('· ' + c);
  console.log('\n—— 垫片更换/力度迁移 ——');
  for (const p of service.diagnosis.padChanges) {
    const [a, b] = p.comparisons;
    console.log(`· ${p.surface}/${p.zone} ${p.profile}：r${a.padRevision} P=${a.pressureKPa}kPa A=${a.contactMm2}mm² → r${b.padRevision} P=${b.pressureKPa}kPa A=${b.contactMm2}mm²`);
  }
  console.log('\n—— 资格核对 ——');
  for (const q of service.qualification) {
    console.log(`【${q.bookingId}】展项 ${q.exhibit}`);
    for (const s of q.surfaces) {
      console.log(`  ${s.surface.padEnd(5)} 组别接受=${s.groupAccepts} 等效声明=${s.equivalenceDeclaration} 资格=${s.eligible ? '合格' : '不合格'} 推荐设置=${s.chosenProfile ?? '-'}`);
      for (const p of s.profiles) {
        for (const ph of p.phases) {
          const okPlans = ph.plans.filter((x) => x.eligible).map((x) => `{${x.zoneSet.join('+')},A=${x.areaMm2}}`);
          console.log(`    ${p.profile.padEnd(7)} ${ph.phase.padEnd(6)} 需面积${ph.areaRequiredMm2} 合格方案=${okPlans.length ? okPlans.join(' ') : '无'}`);
        }
      }
      if (s.retainedZones.length) console.log(`  保留独立可用区：${s.retainedZones.map((z) => `${z.zone}(${z.profile}/r${z.padRevision}/A${z.contactMm2}/P${z.pressureKPa})`).join('；')}`);
      for (const b of s.blockers) console.log(`  ⚠ ${b}`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const siteDir = opts.site ? (isAbsolute(opts.site) ? opts.site : resolve(process.cwd(), opts.site)) : defaultSiteDir;

  if (opts.command === 'demo') {
    const result = await runDemo({ siteDir });
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (opts.command === 'serve') {
    const port = Number(opts.port ?? process.env.PORT ?? 8787);
    const { server, url, model } = await serveApi({ port, siteDir, nowMs: Number(opts.now ?? 24000) });
    console.log(`柜台调度 API 已启动：${url}`);
    console.log('路由：GET /api/day /api/qualification /api/windows?surface=press；POST /api/intake /api/commit /api/credential /api/scan /api/phase /api/switch /api/reproof /api/handover');
    const shutdown = async () => { await model.close(); server.close(() => process.exit(0)); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (opts.command === 'analyze' || opts.command === 'plan') {
    const nowMs = Number(opts.now ?? 24000);
    const model = await buildDayModel({ siteDir, nowMs });
    try {
      if (opts.command === 'analyze') {
        if (opts.json) {
          await mkdir(resolve('out'), { recursive: true });
          process.stdout.write(JSON.stringify({ diagnosis: model.service.diagnosis, qualification: model.service.qualification }, null, 2) + '\n');
        } else {
          printDiagnosis(model);
        }
      } else {
        const options = model.service.planOptions({ nowMs, deadlineBasis: opts.basis ?? 'finish' });
        const windows = {
          press: model.service.windowsFor('press', { nowMs }),
          vibe: model.service.windowsFor('vibe', { nowMs }),
        };
        if (opts.json) {
          process.stdout.write(JSON.stringify({ nowMs, options, windows }, null, 2) + '\n');
        } else {
          console.log(`═══ 排程方案（决策时刻 now=${nowMs}ms，截止口径=${opts.basis ?? 'finish'}）═══`);
          for (const o of options) {
            const assign = o.assignments.map((a) => `${a.bookingId}→${a.surface}(${a.profile})`).join('；');
            console.log(`${o.id} 全可行=${o.feasible}(${o.feasibleCount}/${o.totalCount}) 顺序[${o.order.join('>')}] ${assign}`);
            for (const p of o.placed) {
              if (!p.schedule) { console.log(`   ${p.bookingId} ${p.surface}: 无排程 ${p.reasons.join('；')}`); continue; }
              const e = p.schedule.experience;
              console.log(`   ${p.bookingId.padEnd(12)} ${p.surface.padEnd(5)} 装载[${p.schedule.load.start},${p.schedule.load.end}] 体验[${e.start},${e.end}] 余量${p.schedule.slackMs}ms ${p.feasible ? 'OK' : '超限: ' + p.reasons.join('；')}`);
            }
          }
          console.log('\n当时实际可安排窗口：');
          for (const [surface, wins] of Object.entries(windows)) {
            console.log(`  ${surface}: ${wins.slice(0, 5).map((w) => `[${w.start},${w.end})/${w.durationMs}ms`).join(' ')}`);
          }
        }
      }
    } finally {
      await model.close();
    }
    return;
  }

  console.log('用法：node bin/dispatch.mjs <analyze|plan|demo|serve> [--site site] [--now ms] [--json] [--port n]');
  process.exitCode = 2;
}

main().catch((error) => {
  console.error('调度服务运行失败：', error);
  process.exitCode = 1;
});
