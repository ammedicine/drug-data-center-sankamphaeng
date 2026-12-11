import { Server, TriangleAlert, Wifi, WifiOff } from "lucide-react";

import { CellMeta, DataTable } from "@/components/ui/data-table";
import {
  Card,
  PageHeader,
  StatCard,
  StatusBadge,
  formatDateTime,
  relativeTime,
} from "@/components/ui/primitives";
import { canManageSystem, requireAllFacilityViewer } from "@/lib/auth/rbac";
import { orderAgentsForDisplay } from "@/lib/shared/agent-status";
import { listFacilityOptions } from "@/lib/services/facilities";
import { getFleetSummary, lastSeen, listAgents } from "@/lib/services/monitoring";

import {
  AgentForm,
  AgentRowActions,
  CollapsibleForm,
} from "../forms";

export const metadata = { title: "จัดการ Agent" };
export const dynamic = "force-dynamic";

export default async function AgentsPage() {
  const user = await requireAllFacilityViewer();
  const canManage = canManageSystem(user);
  const [agents, facilities, fleet] = await Promise.all([
    listAgents(null),
    listFacilityOptions(null),
    getFleetSummary(null),
  ]);
  const rows = orderAgentsForDisplay(agents);

  return (
    <>
      <PageHeader
        title="จัดการ Agent"
        subtitle="Agent คือโปรแกรมที่ติดตั้งในเครื่องที่เข้าถึง JHCISDB ของแต่ละ รพ.สต. และส่งข้อมูลออกทาง HTTPS เท่านั้น"
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Agent ทั้งหมด" value={fleet.agentsTotal} icon={Server} />
        <StatCard label="ออนไลน์" value={fleet.online} tone="ok" icon={Wifi} />
        <StatCard
          label="ออฟไลน์"
          value={fleet.offline}
          tone={fleet.offline ? "warn" : "default"}
          icon={WifiOff}
        />
        <StatCard
          label="ซิงก์ล้มเหลว 24 ชม."
          value={fleet.failedBatches24h}
          tone={fleet.failedBatches24h ? "danger" : "default"}
          icon={TriangleAlert}
        />
      </div>

      {canManage ? (
        <div className="my-5">
          {facilities.length ? (
            <CollapsibleForm label="ลงทะเบียน Agent ใหม่">
              <Card className="mt-3">
                <div className="p-5">
                  <AgentForm facilities={facilities} />
                </div>
              </Card>
            </CollapsibleForm>
          ) : (
            <p className="text-[13px] text-muted">กรุณาเพิ่มสถานบริการก่อนสร้าง Agent</p>
          )}
        </div>
      ) : (
        <div className="my-5" />
      )}

      <Card title={`Agent ทั้งหมด (${rows.length})`}>
        <DataTable
          rowKey={(row) => row.id}
          rows={rows}
          compact
          caption="รายการ Agent ทั้งหมด"
          minWidth={canManage ? 930 : 760}
          emptyTitle="ยังไม่มี Agent"
          emptyDescription="สร้าง Agent แล้วนำ enrollment token ไปติดตั้งที่เครื่องของ รพ.สต."
          columns={[
            {
              key: "agent",
              header: "Agent",
              width: canManage ? "23%" : "25%",
              render: (row) => (
                <>
                  <span className="block truncate font-medium text-ink" title={row.name}>{row.name}</span>
                  <CellMeta>
                    <span className="block truncate" title={row.facilityName}>{row.facilityCode} · {row.facilityName}</span>
                  </CellMeta>
                  <span className="mt-0.5 block lg:hidden"><StatusBadge status={row.effectiveStatus} /></span>
                </>
              ),
            },
            {
              key: "host",
              header: "เครื่อง / เวอร์ชัน",
              width: canManage ? "17%" : "18%",
              render: (row) => (
                <span className="block text-[13px] text-muted">
                  <span className="block truncate" title={row.hostname ?? undefined}>{row.hostname ?? "-"}</span>
                  <span className="mt-0.5 block truncate text-xs">
                    agent {row.version ?? "-"} · JHCIS {row.jhcisVersion ?? "-"}
                  </span>
                </span>
              ),
            },
            {
              key: "status",
              header: "สถานะ",
              width: "100px",
              hideBelow: "lg",
              render: (row) => <StatusBadge status={row.effectiveStatus} />,
            },
            {
              key: "heartbeat",
              header: "ติดต่อล่าสุด",
              width: "88px",
              render: (row) => (
                <span className="text-xs text-muted">{relativeTime(lastSeen(row))}</span>
              ),
            },
            {
              key: "sync",
              header: "ซิงก์สำเร็จล่าสุด",
              width: "135px",
              render: (row) => (
                <span className="block whitespace-nowrap text-[12px] text-muted">
                  {formatDateTime(row.lastSuccessfulSyncAt)}
                  <span className="mt-0.5 block text-[11px]">
                    สำเร็จ {row.syncCount} · ล้มเหลว {row.failedCount}
                  </span>
                </span>
              ),
            },
            {
              key: "error",
              header: "ข้อผิดพลาดล่าสุด",
              render: (row) =>
                row.lastError ? (
                  <span className="block truncate text-xs text-danger" title={row.lastError}>
                    {row.lastError}
                  </span>
                ) : (
                  <span className="text-xs text-muted">-</span>
                ),
            },
            ...(canManage ? [{
              key: "actions",
              header: "การทำงาน",
              align: "right" as const,
              width: "172px",
              pinRight: true,
              render: (row: (typeof rows)[number]) => (
                <AgentRowActions agentId={row.id} agentName={row.name} disabled={row.status === "DISABLED"} mode="manage" />
              ),
            }] : []),
          ]}
        />
      </Card>
    </>
  );
}
