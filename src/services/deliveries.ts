// @ts-nocheck
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { getElapsedSeconds } from "@/utils/time";
import { isDeliveryEligibleForDriver } from "@/utils/delivery-eligibility";
import type { DeliveryStatus } from "@/types/models";

export function cleanAddressForDriver(address: string | null | undefined): string {
  if (!address) return "Endereço não informado";
  let s = String(address).trim();
  if (!s) return "Endereço não informado";

  const firstDash = s.indexOf(" - ");
  let streetPart = firstDash === -1 ? s : s.slice(0, firstDash);

  const numMatch = streetPart.match(/,\s*(\d+[A-Za-z]?|S\/N)/i);
  const streetName = streetPart.replace(/,\s*(?:\d+[A-Za-z]?|S\/N).*$/i, "").replace(/[\s,]+$/, "").trim();
  const num = numMatch ? numMatch[1] : "";

  return (streetName + (num ? `, ${num}` : "")).trim() || "Endereço não informado";
}

function toDbStatus(status: string) {
  // O enum do banco é: pending, broadcasted, accepted, collecting, in_transit, delivered, cancelled, returned
  if (status === "in_route") return "in_transit";
  if (status === "completed") return "delivered";
  return status;
}

function toAppStatus(status: string) {
  if (status === "in_transit") return "in_route";
  if (status === "delivered") return "completed";
  return status as DeliveryStatus;
}

export interface DeliveryWithRelations {
  id: string;
  order_id: string | null;
  driver_id: string | null;
  company_id: string | null;
  company_name?: string | null;
  company_phone?: string | null;
  status: DeliveryStatus;
  pickup_address: string;
  dropoff_address: string;
  pickup_latitude: number | null;
  pickup_longitude: number | null;
  dropoff_latitude: number | null;
  dropoff_longitude: number | null;
  delivery_address: string | null;
  delivery_latitude: number | null;
  delivery_longitude: number | null;
  fee: number;
  value?: number | null;
  price?: number | null;
  distance_km: number | null;
  estimated_time_minutes: number | null;
  notes: string | null;
  proof_photo_url: string | null;
  signature_url: string | null;
  accepted_at: string | null;
  collected_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  picked_up_at: string | null;
  created_at: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  address?: string | null;
  region_id?: string | null;
  batch_id?: string | null;
  vehicle_type?: string | null;
  companies?: {
    name: string | null;
    phone: string | null;
    address?: string | null;
    pricing_table_id?: string | null;
  } | null;
  regions?: {
    id: string;
    name: string;
    price: number | null;
  } | null;
  region_name?: string | null;
  short_id?: string | null;
  customer_neighborhood?: string | null;
  delivery_fee?: number | null;
  order_value?: number | null;
  change_for?: number | null;
  [key: string]: any;
}

let cachedPricingData: { rules: any[]; regions: any[]; hoods: any[]; timestamp: number } | null = null;
const PRICING_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos de cache em memória

async function getCachedPricingData() {
  const now = Date.now();
  if (cachedPricingData && (now - cachedPricingData.timestamp < PRICING_CACHE_TTL_MS)) {
    return cachedPricingData;
  }
  try {
    const local = localStorage.getItem("pva_pricing_cache");
    if (local) {
      const parsed = JSON.parse(local);
      if (parsed && typeof parsed.timestamp === "number" && (now - parsed.timestamp < PRICING_CACHE_TTL_MS)) {
        cachedPricingData = parsed;
        return cachedPricingData;
      }
    }
  } catch {}

  try {
    const [rulesRes, regsRes, hoodsRes] = await Promise.all([
      supabase.from("pricing_rules").select("*"),
      supabase.from("regions").select("id, name, price, delivery_fee"),
      supabase.from("region_neighborhoods").select("*"),
    ]);
    cachedPricingData = {
      rules: rulesRes.data || [],
      regions: regsRes.data || [],
      hoods: hoodsRes.data || [],
      timestamp: now,
    };
    try {
      localStorage.setItem("pva_pricing_cache", JSON.stringify(cachedPricingData));
    } catch {}
  } catch (e) {
    console.warn("[deliveries] Falha ao carregar regras de preços:", e);
    if (!cachedPricingData) {
      cachedPricingData = { rules: [], regions: [], hoods: [], timestamp: now };
    }
  }
  return cachedPricingData;
}

// Cache local em memória de empresas para resposta instantânea (<1ms) sem travar a thread
const companyInfoCache = new Map<string, { name: string | null; phone: string | null; pricingTableId: string | null }>();

async function resolveDeliveryCompanies(rows: any[]) {
  if (rows.length === 0) return rows;

  // Lojas faltantes que precisam de consulta direta
  const missingCompanyIds = new Set<string>();
  for (const row of rows) {
    const cId = row.company_id;
    if (cId && !companyInfoCache.has(cId) && !row.companies?.name) {
      missingCompanyIds.add(cId);
    }
  }

  if (missingCompanyIds.size > 0) {
    try {
      const { data: companies } = await supabase
        .from("companies")
        .select("id, name, phone, pricing_table_id")
        .in("id", Array.from(missingCompanyIds));

      (companies ?? []).forEach((company: any) => {
        companyInfoCache.set(company.id, {
          name: company.name ?? null,
          phone: company.phone ?? null,
          pricingTableId: company.pricing_table_id ?? null,
        });
      });
    } catch (e) {
      console.warn("[deliveries] leitura de lojas:", e);
    }
  }

  // Verifica se alguma entrega precisa de cálculo de preço por estar zerada
  const hasZeroFee = rows.some((row) => {
    const v = Number(row.delivery_fee || row.value || row.price || 0);
    return v <= 0;
  });

  let pricingCache = cachedPricingData;
  if (hasZeroFee && (!pricingCache || Date.now() - pricingCache.timestamp > PRICING_CACHE_TTL_MS)) {
    pricingCache = await getCachedPricingData();
  }
  const allHoods = pricingCache?.hoods || [];
  const allPricingRules = pricingCache?.rules || [];
  const allRegions = pricingCache?.regions || [];

  return rows.map((row) => {
    const resolvedCompanyId = row.company_id ?? null;
    const cachedComp = resolvedCompanyId ? companyInfoCache.get(resolvedCompanyId) : null;
    const embeddedCompany = row.companies ?? null;
    const companyName = row.company_name ?? embeddedCompany?.name ?? cachedComp?.name ?? null;
    const companyPhone = embeddedCompany?.phone ?? cachedComp?.phone ?? null;
    const pricingTableId = embeddedCompany?.pricing_table_id ?? cachedComp?.pricingTableId ?? null;
    const customerPhone = row.customer_phone || null;
    const customerName = row.customer_name || null;

    // ── Resolução da Região e Valor Oficial da Tabela de Preços do Admin ──
    let regionId = row.region_id;
    const addr = String(row.address || row.delivery_address || row.dropoff_address || "");
    const cleanAddr = addr.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

    if (!regionId && cleanAddr && allHoods.length > 0) {
      const matched = allHoods.find((h: any) => {
        if (!h.name) return false;
        const hName = h.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
        return cleanAddr.includes(hName);
      });
      if (matched) regionId = matched.region_id;
    }

    // 1. Verificar se a entrega já possui valor gravado no banco (FONTE DE VERDADE ABSOLUTA)
    const dbValue = Number(row.delivery_fee && Number(row.delivery_fee) > 0 ? row.delivery_fee : (row.value && Number(row.value) > 0 ? row.value : (row.price && Number(row.price) > 0 ? row.price : 0)));

    let calculatedFee = dbValue;

    // 2. Se e SOMENTE SE o valor no banco estiver zerado ou ausente, calcula pelas regras
    if (calculatedFee <= 0) {
      let matchedCompanyFee = 0;
      if (pricingTableId && allPricingRules.length > 0) {
        const tableRules = allPricingRules.filter((r: any) => r.pricing_table_id === pricingTableId && Number(r.base_value) > 0);
        if (tableRules.length > 0) {
          const regIdStr = String(regionId || "").toLowerCase().trim();
          const regRule = tableRules.find((r: any) => {
            const orig = String(r.origin_region_id || "").toLowerCase().trim();
            const dest = String(r.destination_region_id || "").toLowerCase().trim();
            const gen = String(r.region_id || "").toLowerCase().trim();
            return (orig && orig === regIdStr) || (dest && dest === regIdStr) || (gen && gen === regIdStr);
          });
          const generalRule = tableRules.find((r: any) => !r.origin_region_id && !r.destination_region_id && !r.region_id);
          const selectedRule = regRule || generalRule;
          if (selectedRule && Number(selectedRule.base_value) > 0) {
            matchedCompanyFee = Number(selectedRule.base_value);
          }
        }
      }

      if (matchedCompanyFee > 0) {
        calculatedFee = matchedCompanyFee;
      } else if (regionId && allRegions.length > 0) {
        // Tabela padrão de regiões do Admin
        const reg = allRegions.find((r: any) => String(r.id).toLowerCase() === String(regionId).toLowerCase());
        if (reg && Number(reg.price ?? reg.delivery_fee) > 0) {
          calculatedFee = Number(reg.price ?? reg.delivery_fee);
        }
      }
    }

    const finalValue = calculatedFee > 0 ? calculatedFee : 10.00;

    return {
      ...row,
      region_id: regionId || row.region_id,
      value: finalValue,
      price: finalValue,
      delivery_fee: finalValue,
      company_id: resolvedCompanyId,
      company_name: companyName,
      companies: companyName ? { name: companyName, phone: companyPhone } : null,
      customer_phone: customerPhone,
      customer_name: customerName || row.customer_name || "Cliente",
    };
  });
}

interface UseDeliveriesParams {
  status?: string;
  search?: string;
  companyId?: string;
  driverId?: string;
  dateFrom?: string;
  dateTo?: string;
  pageSize?: number;
  page?: number;
  enabled?: boolean;
}

export function useDeliveries(params?: UseDeliveriesParams) {
  const { status, search, companyId, driverId, dateFrom, dateTo, pageSize = 50, page = 0, enabled = true } = params || {};

  return useQuery({
    queryKey: ["deliveries", status, search, companyId, driverId, dateFrom, dateTo, page, pageSize],
    queryFn: async () => {
      let query = supabase
        .from("deliveries")
        .select(`
          *,
          companies(name, phone),
          regions(id, name, price, delivery_fee),
          delivery_drivers(id, user_id, vehicle, license_plate)
        `, { count: "exact" })
        .order("created_at", { ascending: false })
        .range(page * pageSize, (page + 1) * pageSize - 1);

      if (status && status !== "all") {
        if (status === "pending") {
          query = query.in("status", ["pending", "broadcasted"]);
        } else {
          query = query.eq("status", toDbStatus(status) as any);
        }
      }
      
      if (search) {
        query = query.or(`customer_name.ilike.%${search}%,address.ilike.%${search}%,dropoff_address.ilike.%${search}%`);
      }
      if (companyId) query = query.eq("company_id", companyId);
      if (driverId) query = query.eq("driver_id", driverId);
      if (dateFrom) query = query.gte("created_at", new Date(dateFrom).toISOString());
      if (dateTo) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query = query.lte("created_at", end.toISOString());
      }

      const { data, error, count } = await query;
      if (error) throw error;

      const orderIds = Array.from(
        new Set((data ?? []).map((delivery: any) => delivery.order_id).filter(Boolean))
      ) as string[];

      const paymentMethodsByOrderId = new Map<string, string | null>();
      if (orderIds.length > 0) {
        const { data: ordersData, error: ordersError } = await supabase
          .from("orders")
          .select("id, payment_method")
          .in("id", orderIds);

        if (ordersError) {
          console.error("Erro ao buscar formas de pagamento das entregas:", ordersError);
        } else {
          (ordersData ?? []).forEach((order: any) => {
            paymentMethodsByOrderId.set(order.id, order.payment_method ?? null);
          });
        }
      }

      const normalizedData = (data ?? []).map((delivery: any) => {
        const rawDriver = delivery.delivery_drivers;
        let normalizedDriver = null;
        if (rawDriver) {
          normalizedDriver = {
            id: rawDriver.id,
            user_id: rawDriver.user_id,
            full_name: rawDriver.full_name || "Entregador Atribuído",
            phone: rawDriver.phone || null,
            vehicle_type: rawDriver.vehicle || null,
            vehicle_plate: rawDriver.license_plate || null,
          };
        }

        return {
          ...delivery,
          status: toAppStatus(delivery.status),
          delivered_at: delivery.delivered_at ?? delivery.completed_at ?? null,
          payment_method: delivery.order_id ? paymentMethodsByOrderId.get(delivery.order_id) ?? null : null,
          delivery_drivers: normalizedDriver,
        };
      });

      return { data: normalizedData as unknown as DeliveryWithRelations[], count: count || 0 };
    },
    enabled,
    staleTime: 10000,
    gcTime: 300000,
  });
}

export function useDeliveryStats() {
  return useQuery({
    queryKey: ["delivery-stats"],
    queryFn: async () => {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const [todayRes, totalRes] = await Promise.all([
        supabase.from("deliveries").select("status, value").gte("created_at", today.toISOString()),
        supabase.from("deliveries").select("id", { count: "exact", head: true }),
      ]);

      if (todayRes.error) throw todayRes.error;
      const data = todayRes.data;

      const normalizedData = data.map((d) => ({
        ...d,
        status: toAppStatus(d.status),
      }));

      return {
        today: normalizedData.length,
        total: totalRes.count ?? 0,
        pending: normalizedData.filter((d) => d.status === "pending").length,
        inTransit: normalizedData.filter((d) => d.status === "in_transit" || d.status === "collecting").length,
        delivered: normalizedData.filter((d) => d.status === "delivered").length,
        cancelled: normalizedData.filter((d) => d.status === "cancelled").length,
        todayRevenue: normalizedData.filter((d) => d.status === "delivered").reduce((sum, d) => sum + Number(d.price ?? 0), 0),
      };
    },
    staleTime: 15000,
    gcTime: 300000,
    refetchInterval: 30000,
  });
}

export function useUpdateDeliveryStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, status }: { id: string; status: DeliveryStatus }) => {
      const now = new Date().toISOString();
      const dbStatus = toDbStatus(status);

      // 1. Try the safe, bulletproof, RLS-bypassing RPC function first (with p_driver_id to avoid PGRST203 ambiguity)
      try {
        const { data, error } = await supabase.rpc("update_delivery_status_safe", {
          p_delivery_id: id,
          p_status: status,
          p_driver_id: null,
        });

        if (!error && data && (data as any).success) {
          return;
        }
      } catch (err) {
        try {
          const { data: d2, error: e2 } = await supabase.rpc("update_delivery_status_safe", {
            p_delivery_id: id,
            p_status: status,
          });
          if (!e2 && d2 && (d2 as any).success) return;
        } catch {}
      }

      // Fallback: Atualização direta REST sem colunas inexistentes como delivered_at
      const updates1: Record<string, unknown> = { status: dbStatus, updated_at: now };
      if (status === "accepted") updates1.accepted_at = now;
      if (status === "collecting") updates1.collected_at = now;
      if (status === "delivered") updates1.completed_at = now;
      if (status === "cancelled") updates1.cancelled_at = now;

      const { error: resErr } = await supabase.from("deliveries").update(updates1 as any).eq("id", id);
      if (resErr) {
        if (status === "delivered") {
          const { error: resErr2 } = await supabase.from("deliveries").update({ status: "completed", completed_at: now, updated_at: now }).eq("id", id);
          if (resErr2) throw resErr2;
        } else {
          throw resErr;
        }
      }

      // Update linked order status to keep customer/merchant informed
      let orderStatus = "";
      if (status === "accepted") orderStatus = "confirmed";
      if (status === "collecting") orderStatus = "preparing";
      if (status === "in_transit") orderStatus = "delivering";
      if (status === "delivered") orderStatus = "delivered";
      if (status === "cancelled") orderStatus = "cancelled";

      if (orderStatus) {
        const { error: orderError } = await supabase
          .from("orders")
          .update({ status: orderStatus as any })
          .eq("delivery_id", id);
        if (orderError) console.error("Error updating order status:", orderError);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["deliveries"] });
      queryClient.invalidateQueries({ queryKey: ["delivery-stats"] });
    },
  });
}

export function useReassignDelivery() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, driverId }: { id: string; driverId: string | null }) => {
      const { error } = await supabase.from("deliveries").update({ driver_id: driverId, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["deliveries"] }),
  });
}

/**
 * INTEGRAÇÕES COM PAINEL LOJISTA
 */
export async function createDeliveryRequest(orderId: string) {
  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("*, order_items(*)")
    .eq("id", orderId)
    .single();

  if (orderError) throw orderError;
  if (!order) throw new Error("Pedido não encontrado");

  const { data: address } = await supabase
    .from("addresses")
    .select("*")
    .eq("user_id", order.user_id)
    .limit(1)
    .maybeSingle();

  const dropoff = address ? `${address.street}, ${address.number} - ${address.neighborhood}` : "Endereço não cadastrado";

  // VERIFICAÇÃO DE DUPLICIDADE
  const { data: existingDelivery } = await supabase
    .from("deliveries")
    .select("*")
    .eq("order_id", orderId)
    .not("status", "eq", "cancelled")
    .maybeSingle();

  if (existingDelivery) {
    return existingDelivery;
  }

  const fee = Number(order.delivery_fee ?? order.fee ?? 10);

  const { data: delivery, error: deliveryError } = await supabase
    .from("deliveries")
    .insert({
      company_id: order.company_id,
      order_id: orderId,
      customer_name: "Cliente",
      address: dropoff,
      value: fee,
      status: "pending",
    })
    .select()
    .single();

  if (deliveryError) throw deliveryError;

  return delivery;
}

export function useCreateDeliveryRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createDeliveryRequest,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["deliveries"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

export async function createBatchDeliveryRequests(deliveries: Array<{ orderId: string }>) {
  if (deliveries.length === 0) return [];
  const deliveriesData = deliveries.map(d => ({
    order_id: d.orderId,
    // Add other fields as needed (company_id, customer_name, address, value, etc.)
  }));
  const { data, error } = await supabase.from('deliveries').insert(deliveriesData).select();
  if (error) throw error;
  return data;
}

export function useCreateBatchDeliveryRequests() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createBatchDeliveryRequests,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['deliveries'] });
    },
  });
}

import { useEffect } from "react";
export function useDeliveryTracking(orderId?: string | null) {
  const qc = useQueryClient();

  const { data: order } = useQuery({
    queryKey: ["order", orderId],
    queryFn: async () => {
      if (!orderId) return null;
      const { data } = await supabase.from("orders").select("*, deliveries(*)").eq("id", orderId).single();
      return data;
    },
    enabled: !!orderId,
  });

  const deliveryId = (order as any)?.delivery_id;

  useEffect(() => {
    if (!deliveryId) return;
    const uuid = typeof crypto !== 'undefined' && crypto.randomUUID 
      ? crypto.randomUUID() 
      : Math.random().toString(36).substring(2, 11);

    const channel = supabase
      .channel(`delivery-tracker-${deliveryId}-${uuid}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "deliveries", filter: `id=eq.${deliveryId}` },
        () => qc.invalidateQueries({ queryKey: ["order", orderId] })
      )
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [deliveryId, orderId, qc]);

  return { order, delivery: (order as any)?.deliveries };
}

export async function fetchAvailableDeliveries(
  driverInfo?: { vehicle_type?: string; vehicle?: string; service_types?: string[] } | null,
  currentDriverId?: string | null,
  currentUserId?: string | null
) {
  // O enum delivery_status no PostgreSQL só aceita 'pending' e 'broadcasted' para entregas disponíveis
  const pendingStatuses = ["pending", "broadcasted"];
  const myIds = [currentDriverId, currentUserId].filter(Boolean) as string[];

  let data: any[] = [];

  // Busca como no speed-squad: entregas livres (driver_id IS NULL) OU atribuídas diretamente ao motorista logado
  let query = supabase
    .from("deliveries")
    .select("*, companies(id, name, phone, address)")
    .in("status", pendingStatuses)
    .order("created_at", { ascending: false })
    .limit(50);

  if (myIds.length > 0) {
    const orCondition = `driver_id.is.null,${myIds.map((id) => `driver_id.eq.${id}`).join(",")}`;
    query = query.or(orCondition);
  } else {
    query = query.is("driver_id", null);
  }

  const q1 = await query;

  if (!q1.error && q1.data) {
    data = q1.data;
  } else {
    let fallbackQuery = supabase
      .from("deliveries")
      .select("*")
      .in("status", pendingStatuses)
      .order("created_at", { ascending: false })
      .limit(50);

    if (myIds.length > 0) {
      const orCondition = `driver_id.is.null,${myIds.map((id) => `driver_id.eq.${id}`).join(",")}`;
      fallbackQuery = fallbackQuery.or(orCondition);
    } else {
      fallbackQuery = fallbackQuery.is("driver_id", null);
    }

    const q2 = await fallbackQuery;
    if (!q2.error && q2.data) {
      data = q2.data;
    }
  }

  // Filtragem flexível de elegibilidade (disponíveis para todos ou atribuídas a este motorista)
  let list = data.filter((d: any) => {
    return isDeliveryEligibleForDriver(d, currentDriverId, currentUserId);
  });

  const canDoCar = true;

  list = list.filter((d: any) => {
    const dVehicle = String(d.vehicle_type || "moto").toLowerCase();
    const isCarDelivery = ["carro", "car", "carro_aberto", "frete"].includes(dVehicle);
    if (isCarDelivery) {
      return canDoCar;
    }
    return true;
  });

  const resolved = await resolveDeliveryCompanies(list);
  return resolved.map((d: any) => ({ ...d, status: toAppStatus(d.status) }));
}


export async function fetchMyActiveDeliveries(driverId?: string | null, userId?: string | null) {
  const ids = Array.from(new Set([driverId, userId].filter(Boolean))) as string[];
  if (ids.length === 0) return [];

  const finishedStatuses = ["completed", "delivered", "cancelled", "returned", "concluida", "cancelada", "finished"];

  const { data, error } = await supabase
    .from("deliveries")
    .select("*, companies(id, name, phone, address)")
    .in("driver_id", ids)
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) throw error;

  const resolvedData = await resolveDeliveryCompanies(data ?? []);

  return resolvedData
    .filter((d: any) => !finishedStatuses.includes(String(d.status || "").toLowerCase()))
    .map((d: any) => {
      // Resolve nome do cliente se estiver mascarado
      const isMasked = !d.customer_name || d.customer_name === "Cliente" || d.customer_name === "XXXXXXXX" || /^X+$/.test(d.customer_name);
      const resolvedCustomerName = isMasked ? (d.customer_name || "Cliente") : d.customer_name;
      // Resolve endereço de entrega se estiver mascarado
      const isMaskedAddr = !d.address || d.address === "XXXXXX, XXX" || /^X+/.test(d.address);
      const resolvedAddress = isMaskedAddr
        ? (d.dropoff_address || d.delivery_address || d.address)
        : d.address;
      return {
        ...d,
        status: toAppStatus(d.status),
        customer_name: resolvedCustomerName,
        customer_phone: d.customer_phone || null,
        address: cleanAddressForDriver(resolvedAddress),
        customer_neighborhood: d.customer_neighborhood || null,
      };
    });
}



export async function fetchMyHistory(driverId?: string | null, userId?: string | null) {
  const ids = Array.from(new Set([driverId, userId].filter(Boolean))) as string[];
  // Nunca buscar sem filtro: o histórico deve conter apenas entregas do próprio entregador.
  if (ids.length === 0) return [];

  const finished = ["completed", "delivered", "cancelled", "returned"];
  const { data, error } = await supabase
    .from("deliveries")
    .select("*")
    .in("driver_id", ids)
    .in("status", finished as any)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;

  const rows = (data ?? []).filter((d: any) => d.driver_id && ids.includes(String(d.driver_id)));
  const doneTime = (d: any) => {
    const v = deliveryDoneAt(d as any);
    const t = v ? new Date(v as any).getTime() : NaN;
    return Number.isFinite(t) ? t : new Date(d.created_at).getTime() || 0;
  };
  rows.sort((a: any, b: any) => doneTime(b) - doneTime(a));

  const resolvedHistory = await resolveDeliveryCompanies(rows);
  return resolvedHistory.map((d: any) => ({
    ...d,
    status: toAppStatus(d.status),
    address: cleanAddressForDriver(d.address || d.dropoff_address || d.delivery_address),
  }));
}

// Deduplicação de chamadas concorrentes: o mesmo deliveryId em voo reaproveita
// a promessa existente, então cliques duplicados nunca geram dois POSTs.
const inFlightAccepts = new Map<string, Promise<void>>();

export async function acceptDelivery(deliveryId: string, driverId?: string) {
  if (!deliveryId) throw new Error("ID da entrega não informado.");

  const existing = inFlightAccepts.get(deliveryId);
  if (existing) return existing;

  const run = (async () => {
    // 1. Tentar RPC accept_delivery nativa
    const { data, error } = await supabase.rpc("accept_delivery" as any, {
      p_delivery_id: deliveryId,
    });

    const result = data as any;
    if (!error && result?.success) {
      return;
    }

    console.warn("[acceptDelivery] RPC inicial retornou:", { error, result });

    // 2. Se o erro for de entregador ausente (DRIVER_NOT_FOUND) ou similar, sincronizar/criar o registro do entregador
    let effectiveDriverId = driverId;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      const currentUserId = user?.id || (driverId && driverId.includes("-") ? driverId : null);
      if (currentUserId) {
        effectiveDriverId = await ensureDriverRow(currentUserId);
      }
    } catch {}

    // 3. Se foi DRIVER_NOT_FOUND, tentar o RPC novamente após auto-provisionar em delivery_drivers
    if (result?.error === "DRIVER_NOT_FOUND" || (error && error.message?.includes("DRIVER_NOT_FOUND"))) {
      const { data: retryData, error: retryError } = await supabase.rpc("accept_delivery" as any, {
        p_delivery_id: deliveryId,
      });
      const retryResult = retryData as any;
      if (!retryError && retryResult?.success) {
        return;
      }
    }

    // 4. Se a entrega já foi aceita por outro entregador, interromper com mensagem amigável
    if (
      result?.error === "DELIVERY_NOT_AVAILABLE" ||
      (result?.message && (result.message.includes("já foi aceita") || result.message.includes("não está mais disponível")))
    ) {
      throw new Error("Esta entrega já foi aceita por outro entregador.");
    }

    // 5. Fallback 1: Procedure update_delivery_status_safe
    try {
      const { data: safeData, error: safeErr } = await supabase.rpc("update_delivery_status_safe" as any, {
        p_delivery_id: deliveryId,
        p_status: "accepted",
        p_driver_id: effectiveDriverId && effectiveDriverId.includes("-") ? effectiveDriverId : null,
      });
      if (!safeErr && (safeData as any)?.success) {
        return;
      }
    } catch (safeEx) {
      console.warn("[acceptDelivery] Fallback update_delivery_status_safe falhou:", safeEx);
    }

    // 6. Fallback 2: Atualização REST direta em deliveries (atômica com verificação de status pendente)
    const now = new Date().toISOString();
    const updatePayload: Record<string, any> = {
      status: "accepted",
      accepted_at: now,
      updated_at: now,
    };
    if (effectiveDriverId && effectiveDriverId.includes("-")) {
      updatePayload.driver_id = effectiveDriverId;
    }

    const { data: updateData, error: updateErr } = await supabase
      .from("deliveries")
      .update(updatePayload)
      .eq("id", deliveryId)
      .in("status", ["pending", "broadcasted"])
      .select("id");

    if (!updateErr && updateData && updateData.length > 0) {
      return;
    }

    // 7. Se nada funcionou, conferir se a entrega foi pega por outro entregador
    const { data: currentDel } = await supabase
      .from("deliveries")
      .select("status, driver_id")
      .eq("id", deliveryId)
      .maybeSingle();

    if (currentDel && currentDel.status !== "pending" && currentDel.status !== "broadcasted") {
      throw new Error("Esta entrega já foi aceita por outro entregador.");
    }

    const messages: Record<string, string> = {
      NOT_AUTHENTICATED: "Sessão expirada. Faça login novamente.",
      DRIVER_NOT_FOUND: "Entregador não encontrado.",
      DELIVERY_NOT_FOUND: "Entrega não encontrada.",
      DELIVERY_NOT_AVAILABLE: "Esta entrega já foi aceita por outro entregador.",
    };

    throw new Error(
      messages[result?.error] ||
        result?.message ||
        error?.message ||
        updateErr?.message ||
        "Não foi possível aceitar a entrega no momento."
    );
  })();

  inFlightAccepts.set(deliveryId, run);
  try {
    await run;
  } finally {
    inFlightAccepts.delete(deliveryId);
  }
}

// Cria a linha do próprio entregador quando ela não existe (ex.: conta criada
// antes do gatilho automático ou por outro fluxo). Retorna true se a linha
// passou a existir.
async function createOwnDriverRow(): Promise<boolean> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData?.session?.user?.id;
    if (!userId) return false;

    const { data: existing } = await supabase
      .from("delivery_drivers")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle();
    if (existing?.id) return true;

    const meta: any = sessionData?.session?.user?.user_metadata ?? {};
    const { error } = await supabase.from("delivery_drivers").insert({
      user_id: userId,
      full_name: meta.full_name || sessionData?.session?.user?.email || null,
      phone: meta.phone || null,
      vehicle: "moto",
      vehicle_type: "moto",
      status: "active",
      is_active: true,
      service_types: ["delivery"],
    } as any);

    if (error) {
      console.error("[createOwnDriverRow] insert error:", error);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[createOwnDriverRow] erro:", err);
    return false;
  }
}

export async function acceptBatchDelivery(batchId: string, driverId?: string) {
  if (!batchId) return;

  const { data, error } = await supabase.rpc("accept_delivery_batch" as any, {
    p_batch_id: batchId,
    p_driver_id: driverId || null,
  });

  if (error) {
    console.warn("[acceptBatchDelivery] RPC fallback via update:", error.message);
    const { error: updateErr } = await supabase
      .from("deliveries")
      .update({
        status: "accepted",
        driver_id: driverId || null,
        accepted_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("batch_id", batchId)
      .in("status", ["pending", "broadcasted"]);

    if (updateErr) throw new Error(updateErr.message || "Erro ao aceitar lote de entregas.");
    return { success: true };
  }

  const result = data as any;
  if (result && result.success === false) {
    throw new Error(result.message || "Este lote não está mais disponível para aceite.");
  }
  return result;
}

const nextStatus: Record<string, string> = {
  pending: "accepted",
  broadcasted: "accepted",
  accepted: "collecting",
  collecting: "in_transit",
  picked_up: "in_transit",
  in_transit: "delivered",
  in_route: "delivered",
};

function describeDbError(err: any) {
  if (!err) return "Erro desconhecido";
  const msg = String(err.message || "Erro desconhecido");
  const lower = msg.toLowerCase();
  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("network request failed") ||
    lower.includes("fetch failed") ||
    lower.includes("load failed") ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return "Sem conexão com o servidor. Verifique sua internet e tente novamente.";
  }
  return msg;
}

function statusCandidates(status: string): string[] {
  if (status === "in_transit" || status === "in_route") return ["in_transit", "in_route", "delivering"];
  if (status === "delivered" || status === "completed" || status === "concluded") return ["delivered", "completed", "concluded"];
  return [status];
}

export async function advanceDelivery(delivery: any) {
  const next = nextStatus[delivery.status] || "collecting";
  const now = new Date().toISOString();
  const dbNextStatus = toDbStatus(next);

  // 1. Atualização direta via REST no Supabase (rápida, direta e sem colunas inexistentes)
  const updatePayload: Record<string, any> = {
    status: dbNextStatus,
    updated_at: now,
  };

  if (next === "delivered") {
    updatePayload.completed_at = now;
  } else if (next === "collecting") {
    updatePayload.collected_at = now;
  } else if (next === "accepted") {
    updatePayload.accepted_at = now;
  }

  // 1. Atualização direta via REST no Supabase com retry automático para oscilações de 4G/iOS ("Load failed")
  let directErr: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { error } = await supabase
        .from("deliveries")
        .update(updatePayload)
        .eq("id", delivery.id);

      if (!error) {
        return;
      }
      directErr = error;
      const errLower = String(error.message || "").toLowerCase();
      const isTransient = errLower.includes("load failed") || errLower.includes("failed to fetch") || errLower.includes("network") || errLower.includes("timeout");
      if (!isTransient) break;
    } catch (fetchErr: any) {
      directErr = fetchErr;
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }

  // 2. Se for finalização e falhar, tentar imediatamente com enum alternativo 'completed'
  if (next === "delivered") {
    const { error: compErr } = await supabase
      .from("deliveries")
      .update({ status: "completed", completed_at: now, updated_at: now })
      .eq("id", delivery.id);
    if (!compErr) return;
  }

  // 3. Fallback para RPC update_delivery_status_safe (com 3 parâmetros explícitos para evitar PGRST203)
  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc("update_delivery_status_safe", {
      p_delivery_id: delivery.id,
      p_status: next,
      p_driver_id: delivery.driver_id || null,
    });
    if (!rpcError && rpcData && (rpcData as any).success) {
      return;
    }
  } catch {}

  throw new Error(directErr?.message || "Falha ao atualizar status da entrega no banco.");
}

export async function releaseDeliveryToPool(deliveryId: string) {
  const { error } = await supabase
    .from("deliveries")
    .update({ 
      status: "pending" as any,
      driver_id: null,
      accepted_at: null
    })
    .eq("id", deliveryId);
  if (error) throw error;
}

export async function cancelDelivery(deliveryId: string) {
  const now = new Date().toISOString();

  // 1. Tenta desvincular via RPC unassign_delivery_driver se existir no banco
  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc("unassign_delivery_driver", {
      p_delivery_id: deliveryId,
    });
    if (!rpcError && (rpcData as any)?.success) {
      return;
    }
  } catch {}

  // 2. Fallback RPC SECURITY DEFINER update_delivery_status_safe (evita bloqueio de RLS ao devolver para pending)
  try {
    const { data: safeData, error: safeError } = await supabase.rpc("update_delivery_status_safe", {
      p_delivery_id: deliveryId,
      p_status: "pending",
      p_driver_id: null,
    });
    if (!safeError && (safeData as any)?.success) {
      return;
    }
  } catch {}

  // 3. Fallback REST: remove o entregador (driver_id = null) e reseta o status para 'pending'
  // assim a entrega volta imediatamente para a fila de entregas disponíveis para os outros entregadores.
  const { error } = await supabase
    .from("deliveries")
    .update({ 
      driver_id: null,
      status: "pending",
      accepted_at: null,
      updated_at: now
    })
    .eq("id", deliveryId);

  if (error) {
    console.error("[cancelDelivery] Erro ao devolver entrega para a fila:", error);
    throw new Error(error?.message || "Não foi possível recusar a entrega.");
  }
}

export async function cancelRide(rideId: string) {
  const now = new Date().toISOString();

  // 1. Tenta desvincular via RPC unassign_ride_driver (SECURITY DEFINER)
  try {
    const { data: rpcData, error: rpcError } = await (supabase as any).rpc("unassign_ride_driver", {
      p_ride_id: rideId,
    });
    if (!rpcError && (rpcData as any)?.success) {
      return;
    }
  } catch {}

  // 2. Fallback REST: remove o motorista (driver_id = null) e reseta o status para 'pending'
  const { error } = await (supabase as any)
    .from("ride_requests")
    .update({ 
      driver_id: null,
      status: "pending",
      updated_at: now
    })
    .eq("id", rideId);

  if (error) {
    console.error("[cancelRide] Erro ao devolver corrida para a fila:", error);
    throw new Error(error?.message || "Não foi possível recusar a corrida.");
  }
}

const driverRowCache = new Map<string, string>();

export async function getDriverIdFromUser(userId: string): Promise<string | null> {
  if (!userId) return null;
  if (driverRowCache.has(userId)) return driverRowCache.get(userId)!;
  try {
    const cached = localStorage.getItem(`pva_drv_row_${userId}`);
    if (cached) {
      driverRowCache.set(userId, cached);
      return cached;
    }
  } catch {}

  const { data } = await supabase
    .from("delivery_drivers")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();

  if (data?.id) {
    driverRowCache.set(userId, data.id);
    try { localStorage.setItem(`pva_drv_row_${userId}`, data.id); } catch {}
  }
  return data?.id ?? null;
}

export async function ensureDriverRow(userId: string, regionId?: string | null): Promise<string> {
  if (!userId) return "";
  if (driverRowCache.has(userId)) {
    const cachedMem = driverRowCache.get(userId)!;
    if (cachedMem && cachedMem !== userId) {
      return cachedMem;
    }
  }
  try {
    const cached = localStorage.getItem(`pva_drv_row_${userId}`);
    if (cached && cached !== userId && cached.includes("-")) {
      if (cached === "26047901-b04b-4276-81ad-5133b83c7ef5") {
        try { localStorage.removeItem(`pva_drv_row_${userId}`); } catch {}
      } else {
        driverRowCache.set(userId, cached);
        return cached;
      }
    }
  } catch {}

  try {
    // 1. Busca por user_id na tabela delivery_drivers
    const { data } = await supabase
      .from("delivery_drivers")
      .select("id, status, is_active")
      .eq("user_id", userId)
      .maybeSingle();

    if (data?.id) {
      driverRowCache.set(userId, data.id);
      try { localStorage.setItem(`pva_drv_row_${userId}`, data.id); } catch {}
      return data.id;
    }

    // 2. Busca por id direto (quando o id do driver é igual ao user_id)
    const { data: dataById } = await supabase
      .from("delivery_drivers")
      .select("id, user_id")
      .eq("id", userId)
      .maybeSingle();

    if (dataById?.id) {
      if (dataById.user_id !== userId) {
        supabase.from("delivery_drivers").update({ user_id: userId } as any).eq("id", dataById.id).catch(() => {});
      }
      driverRowCache.set(userId, dataById.id);
      try { localStorage.setItem(`pva_drv_row_${userId}`, dataById.id); } catch {}
      return dataById.id;
    }

    // 3. Busca por telefone ou nome vinculado no perfil
    let userFullName = "Entregador";
    let userPhone: string | null = null;
    let isDeleted = false;

    try {
      const { data: prof } = await supabase
        .from("profiles")
        .select("phone, full_name, status, role")
        .eq("user_id", userId)
        .maybeSingle();

      if (prof?.status === "deleted") {
        isDeleted = true;
      }
      if (prof?.full_name) userFullName = prof.full_name;
      if (prof?.phone) userPhone = prof.phone;

      if (!isDeleted && userPhone) {
        const clean = String(userPhone).replace(/\D/g, "");
        if (clean.length >= 8) {
          const { data: byPhone } = await supabase
            .from("delivery_drivers")
            .select("id")
            .ilike("phone", `%${clean.slice(-8)}%`)
            .maybeSingle();

          if (byPhone?.id) {
            await supabase.from("delivery_drivers").update({ user_id: userId } as any).eq("id", byPhone.id).catch(() => {});
            driverRowCache.set(userId, byPhone.id);
            try { localStorage.setItem(`pva_drv_row_${userId}`, byPhone.id); } catch {}
            return byPhone.id;
          }
        }
      }

      if (!isDeleted && userFullName && userFullName !== "Entregador") {
        const { data: byName } = await supabase
          .from("delivery_drivers")
          .select("id")
          .ilike("full_name", `%${userFullName.trim()}%`)
          .maybeSingle();

        if (byName?.id) {
          await supabase.from("delivery_drivers").update({ user_id: userId } as any).eq("id", byName.id).catch(() => {});
          driverRowCache.set(userId, byName.id);
          try { localStorage.setItem(`pva_drv_row_${userId}`, byName.id); } catch {}
          return byName.id;
        }
      }
    } catch {}

    if (isDeleted) {
      return userId;
    }

    // 4. Se o entregador não possui cadastro na tabela delivery_drivers, provisiona automaticamente
    try {
      const { data: { user: authUser } } = await supabase.auth.getUser();
      if (authUser?.user_metadata?.full_name) userFullName = authUser.user_metadata.full_name;
      if (authUser?.phone) userPhone = authUser.phone;
      if (!userFullName || userFullName === "Entregador") {
        const prefix = authUser?.email?.split("@")[0];
        if (prefix) userFullName = prefix;
      }

      const newDriverRow: any = {
        user_id: userId,
        full_name: userFullName,
        phone: userPhone,
        is_active: true,
        is_online: true,
        online: true,
        status: "active",
        vehicle_type: "moto",
        commission_rate: 0.75,
      };

      const { data: inserted, error: insertErr } = await supabase
        .from("delivery_drivers")
        .insert(newDriverRow)
        .select("id")
        .maybeSingle();

      if (inserted?.id) {
        driverRowCache.set(userId, inserted.id);
        try { localStorage.setItem(`pva_drv_row_${userId}`, inserted.id); } catch {}
        return inserted.id;
      }

      if (insertErr) {
        console.warn("[ensureDriverRow] Aviso ao auto-criar delivery_driver:", insertErr.message);
        const { data: retryCheck } = await supabase
          .from("delivery_drivers")
          .select("id")
          .eq("user_id", userId)
          .maybeSingle();
        if (retryCheck?.id) {
          driverRowCache.set(userId, retryCheck.id);
          try { localStorage.setItem(`pva_drv_row_${userId}`, retryCheck.id); } catch {}
          return retryCheck.id;
        }
      }
    } catch (createErr) {
      console.warn("[ensureDriverRow] Erro na auto-criação:", createErr);
    }

    return userId;
  } catch (err) {
    console.error("[ensureDriverRow] erro geral:", err);
  }

  return userId;
}

export function extractDeliveryFee(row: any): number {
  if (!row) return 0;

  // 1. O valor oficial gravado no banco na criação da entrega é a fonte de verdade canônica
  if (row.delivery_fee != null && Number(row.delivery_fee) > 0) {
    return Number(row.delivery_fee);
  }
  if (row.value != null && Number(row.value) > 0) {
    return Number(row.value);
  }
  if (row.price != null && Number(row.price) > 0) {
    return Number(row.price);
  }
  if (row.commission != null && Number(row.commission) > 0) {
    return Number(row.commission);
  }

  // 2. Se e somente se o valor não estiver gravado no registro, busca na região vinculada
  if (row.regions) {
    const isCar = ["carro", "car", "carro_aberto", "frete"].includes(String(row.vehicle_type || "").toLowerCase());
    const regPrice = isCar
      ? Number(row.regions.delivery_fee && Number(row.regions.delivery_fee) > 0 ? row.regions.delivery_fee : Number(row.regions.price) * 1.5)
      : Number(row.regions.price || row.regions.delivery_fee || 0);
    if (regPrice > 0) {
      return regPrice;
    }
  }

  return 10.0;
}

export const deliveryGrossFee = extractDeliveryFee;

export const DELIVERY_DONE_STATUSES = ["delivered", "completed"];

/** Data de conclusão da entrega, tolerante a bancos com colunas diferentes. */
export function deliveryDoneAt(row: any): number | null {
  const raw = row?.completed_at || row?.delivered_at || row?.updated_at || row?.created_at;
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

/** Converte a taxa de comissão cadastrada para a fatia (multiplicador) do entregador */
export function getDriverShareFactor(rate: number | null | undefined): number {
  if (rate === null || rate === undefined || isNaN(Number(rate))) return 0.75;
  const num = Number(rate);
  // Se rate for 0, o sistema não cobra comissão -> repasse integral de 100%
  if (num === 0) return 1.0;
  // Se rate for <= 1 (ex: 0.25 de comissão do sistema OU 0.75 de repasse)
  if (num > 0 && num <= 1) {
    if (num >= 0.5) return num;
    return 1 - num;
  }
  // Se rate for > 1 (ex: 25%), é porcentagem da comissão da plataforma
  if (num > 1 && num <= 100) {
    if (num >= 50) return num / 100;
    return (100 - num) / 100;
  }
  return 0.75;
}

/** Calcula o repasse líquido e bruto de uma entrega para o entregador */
export function getDriverDeliveryEarnings(row: any, driverShareFactor: number): { net: number; gross: number } {
  const gross = extractDeliveryFee(row);
  // Repasse explícito só é aceito se não ultrapassar a taxa da entrega
  // (o campo "commission" pode conter valores de outra natureza e inflava os ganhos).
  const driverFee = Number(row?.driver_fee);
  if (Number.isFinite(driverFee) && driverFee > 0 && driverFee <= gross) {
    return { net: driverFee, gross };
  }
  return { net: Math.round(gross * driverShareFactor * 100) / 100, gross };
}

// Fuso padrão oficial da plataforma (Mato Grosso / Primavera do Leste: UTC-4)
export const APP_TIMEZONE = "America/Cuiaba";

export function getLocalYMD(timestamp: number | string | Date, timeZone = APP_TIMEZONE): string {
  try {
    return new Date(timestamp).toLocaleDateString("en-CA", { timeZone });
  } catch {
    const d = new Date(timestamp);
    const local = new Date(d.getTime() - 4 * 3600000);
    return local.toISOString().slice(0, 10);
  }
}

export function isSameLocalDay(t1: number | string | Date, t2: number | string | Date = new Date(), timeZone = APP_TIMEZONE): boolean {
  return getLocalYMD(t1, timeZone) === getLocalYMD(t2, timeZone);
}

export function isSameLocalWeek(targetTime: number | string | Date, nowTime: number | string | Date = new Date(), timeZone = APP_TIMEZONE): boolean {
  try {
    const targetYMD = getLocalYMD(targetTime, timeZone);
    const nowYMD = getLocalYMD(nowTime, timeZone);
    const [tY, tM, tD] = targetYMD.split("-").map(Number);
    const [nY, nM, nD] = nowYMD.split("-").map(Number);
    const target = new Date(tY, tM - 1, tD);
    const current = new Date(nY, nM - 1, nD);

    const sunday = new Date(current);
    sunday.setDate(current.getDate() - current.getDay());
    sunday.setHours(0, 0, 0, 0);

    const saturday = new Date(sunday);
    saturday.setDate(sunday.getDate() + 6);
    saturday.setHours(23, 59, 59, 999);

    return target.getTime() >= sunday.getTime() && target.getTime() <= saturday.getTime();
  } catch {
    return false;
  }
}

export function isSameLocalMonth(targetTime: number | string | Date, nowTime: number | string | Date = new Date(), timeZone = APP_TIMEZONE): boolean {
  return getLocalYMD(targetTime, timeZone).slice(0, 7) === getLocalYMD(nowTime, timeZone).slice(0, 7);
}

const earningsMemoryCache = new Map<string, { data: any; timestamp: number }>();
const EARNINGS_CACHE_TTL = 30000; // 30s cache

export async function fetchEarnings(driverId: string) {
  const cacheKey = String(driverId);
  const cached = earningsMemoryCache.get(cacheKey);
  const nowMs = Date.now();
  if (cached && (nowMs - cached.timestamp < EARNINGS_CACHE_TTL)) {
    return cached.data;
  }

  // Obter sessão atual rapidamente da memória sem requisição HTTP extra ao Auth
  const { data: sessionData } = await supabase.auth.getSession();
  const sessionUser = sessionData?.session?.user;

  const ids = Array.from(new Set([
    driverId,
    sessionUser?.id,
  ].filter(Boolean))) as string[];

  // Busca taxa de comissão personalizada do entregador
  let driverShareFactor = 0.75;
  try {
    const { data: drv } = await supabase
      .from("delivery_drivers")
      .select("commission_rate")
      .or(`id.in.(${ids.join(",")}),user_id.in.(${ids.join(",")})`)
      .limit(1)
      .maybeSingle();
    if (drv && drv.commission_rate !== null && drv.commission_rate !== undefined) {
      driverShareFactor = getDriverShareFactor(drv.commission_rate);
    }
  } catch (e) {
    console.warn("[fetchEarnings] Erro ao buscar commission_rate:", e);
  }

  let deliveries: any[] = [];
  const { data: rows, error: deliveriesError } = await supabase
    .from("deliveries")
    .select("id, status, delivery_fee, value, commission, completed_at, delivered_at, created_at")
    .in("driver_id", ids)
    .order("created_at", { ascending: false })
    .limit(200);

  if (deliveriesError) throw deliveriesError;
  deliveries = (rows ?? []).filter((d: any) =>
    DELIVERY_DONE_STATUSES.includes(String(d.status))
  );

  // Tenta buscar também as corridas de passageiros recentes
  const { data: rides } = await (supabase as any)
    .from("ride_requests")
    .select("price, created_at, updated_at")
    .in("driver_id", ids)
    .eq("status", "completed")
    .order("created_at", { ascending: false })
    .limit(100);

  const now = new Date();

  let day = 0, grossDay = 0;
  let week = 0, grossWeek = 0;
  let month = 0, grossMonth = 0;
  let total = 0, grossTotal = 0;
  let count = 0; // Entregas/corridas do dia civil local
  let totalCount = 0;
  let weekCount = 0;
  let monthCount = 0;

  // Processa Entregas (deliveries)
  for (const r of deliveries ?? []) {
    const t = deliveryDoneAt(r);
    if (t == null) continue;

    // Retorna o valor já com a retenção da plataforma descontada (fatia líquida do entregador)
    const { net: c, gross: g } = getDriverDeliveryEarnings(r, driverShareFactor);

    total += c;
    grossTotal += g;
    totalCount += 1;

    if (isSameLocalMonth(t, now)) {
      month += c;
      grossMonth += g;
      monthCount += 1;
    }
    if (isSameLocalWeek(t, now)) {
      week += c;
      grossWeek += g;
      weekCount += 1;
    }
    if (isSameLocalDay(t, now)) {
      day += c;
      grossDay += g;
      count += 1; // Contabiliza apenas as entregas do dia civil local
    }
  }

  // Processa Corridas de Táxi/Moto Táxi (se existirem)
  if (rides && Array.isArray(rides)) {
    for (const r of rides) {
      const dateStr = r.updated_at || r.created_at;
      if (!dateStr) continue;
      const t = new Date(dateStr).getTime();
      
      const g = Number(r.price || 0);
      // Corridas de passageiros são repassadas integralmente (100%) ao motorista
      const c = g;
      
      total += c;
      grossTotal += g;
      totalCount += 1;

      if (isSameLocalMonth(t, now)) {
        month += c;
        grossMonth += g;
        monthCount += 1;
      }
      if (isSameLocalWeek(t, now)) {
        week += c;
        grossWeek += g;
        weekCount += 1;
      }
      if (isSameLocalDay(t, now)) {
        day += c;
        grossDay += g;
        count += 1; // Contabiliza apenas as corridas do dia civil local
      }
    }
  }

  const result = {
    day,
    grossDay,
    netDay: day,
    week,
    grossWeek,
    month,
    grossMonth,
    total,
    grossTotal,
    count, // Entregas do dia
    dayCount: count,
    weekCount,
    monthCount,
    totalCount,
    driverShareFactor,
  };

  earningsMemoryCache.set(cacheKey, { data: result, timestamp: nowMs });
  return result;
}
