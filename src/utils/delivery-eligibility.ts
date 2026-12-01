import { getElapsedSeconds } from "./time";

export const ADMIN_WINDOW_SECONDS = 120; // 2 minutos (120 segundos) de janela exclusiva do Painel Admin

/**
 * Regra de Elegibilidade de Entregas:
 * 1. Não elegível se já finalizada/cancelada.
 * 2. Se atribuída a outro entregador específico, ignora.
 * 3. Se atribuída diretamente ao entregador logado pelo Admin ou transmitida (broadcasted):
 *    DISPONÍVEL E NOTIFICA IMEDIATAMENTE!
 * 4. Se for pendente geral (sem motorista atribuído):
 *    Respeita a janela exclusiva de 2 minutos (120s) do Painel Admin.
 *    Só aparece para o entregador aceitar após 120 segundos se o Admin não direcionar para ninguém.
 */
export function isDeliveryEligibleForDriver(
  delivery: any,
  currentDriverId?: string | null,
  currentUserId?: string | null
): boolean {
  if (!delivery) return false;

  const status = String(delivery.status || "").toLowerCase();

  // Se já finalizada ou cancelada, nunca elegível
  if (["completed", "delivered", "cancelled", "returned", "concluida", "cancelada"].includes(status)) {
    return false;
  }

  const assignedId = delivery.driver_id ? String(delivery.driver_id).toLowerCase().trim() : "";
  const isAssigned = Boolean(assignedId && assignedId !== "none" && assignedId !== "00000000-0000-0000-0000-000000000000");

  const myIds = [currentDriverId, currentUserId]
    .filter(Boolean)
    .map((id) => String(id).toLowerCase().trim());

  // 1. Se atribuída para outro entregador específico (ou sem IDs de contexto), não oferece
  if (isAssigned && (myIds.length === 0 || !myIds.includes(assignedId))) {
    return false;
  }

  // 2. Se atribuída diretamente para o motorista logado pelo Admin: DISPONÍVEL E NOTIFICA IMEDIATAMENTE!
  if (isAssigned && myIds.includes(assignedId)) {
    return true;
  }

  // 3. Se transmitida para todos pelo Admin (broadcasted): DISPONÍVEL IMEDIATAMENTE!
  if (status === "broadcasted") {
    return true;
  }

  // 4. Se a entrega foi devolvida / reaberta por um entregador (updated_at > created_at em mais de 5s):
  // DISPONÍVEL IMEDIATAMENTE para outros entregadores!
  let isReopened = false;
  if (delivery.updated_at && delivery.created_at && delivery.updated_at !== delivery.created_at) {
    const createdMs = new Date(String(delivery.created_at).replace(" ", "T")).getTime();
    const updatedMs = new Date(String(delivery.updated_at).replace(" ", "T")).getTime();
    if (!isNaN(createdMs) && !isNaN(updatedMs) && updatedMs - createdMs > 5000 && getElapsedSeconds(delivery.updated_at) <= 300) {
      isReopened = true;
    }
  }
  if (isReopened) {
    return true;
  }

  // 5. Se o status for pendente/aberto e NÃO estiver atribuída:
  // REGRA DOS 2 MINUTOS DO ADMIN: Só fica disponível para aceite após completar 120 segundos da criação!
  const validPendingStatuses = ["pending", "pending_assignment", "created", "open", "em_aberto", "pendente"];
  if (validPendingStatuses.includes(status)) {
    if (delivery.created_at) {
      const elapsed = getElapsedSeconds(delivery.created_at);
      if (elapsed < ADMIN_WINDOW_SECONDS) {
        return false; // Janela exclusiva do Painel Admin (2 minutos)
      }
    }
    return true;
  }

  return false;
}
