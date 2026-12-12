import { useEffect, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { toast } from "sonner";
import { ThemeToggle } from "./ThemeToggle";
import iconPrimavera from "@/assets/primavera-icon-v3.png";
import { DeliveryOverlay } from "@/plugins/DeliveryOverlay";
import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { stopGlobalAudioAlert } from "@/hooks/useAudioAlert";

export function DriverHeader() {
  const { user } = useAuth();
  const [online, setOnline] = useState<boolean>(() => {
    if (typeof window !== "undefined" && user?.id) {
      return localStorage.getItem(`driver_is_online_${user.id}`) === "true";
    }
    return false;
  });
  const [name, setName] = useState<string>(() => {
    if (typeof window !== "undefined" && user?.id) {
      return localStorage.getItem(`driver_name_${user.id}`) || "Entregador";
    }
    return "Entregador";
  });
  const locationWatchRef = useRef<number | null>(null);
  const lastLocationUpdateRef = useRef<{ lat: number; lng: number; time: number }>({ lat: 0, lng: 0, time: 0 });

  useEffect(() => {
    if (!user || typeof window === "undefined") return;

    // Carrega status e nome salvos do localStorage imediatamente
    const localStatus = localStorage.getItem(`driver_is_online_${user.id}`);
    if (localStatus === "true") {
      setOnline(true);
    }
    const localName = localStorage.getItem(`driver_name_${user.id}`);
    if (localName) {
      setName(localName);
    }

    const loadDriverInfo = async () => {
      let drvData: any = null;
      let profData: any = null;

      const [drvRes, profRes] = await Promise.all([
        supabase.from("delivery_drivers").select("is_online, full_name").eq("user_id", user.id).maybeSingle(),
        supabase.from("profiles").select("full_name").eq("user_id", user.id).maybeSingle()
      ]);

      if (drvRes.data) {
        drvData = drvRes.data;
      } else {
        const { data: drv2 } = await supabase.from("delivery_drivers").select("is_online, full_name").eq("id", user.id).maybeSingle();
        if (drv2) {
          drvData = drv2;
        }
      }

      profData = profRes.data;

      const drv = drvData;
      const prof = profData;

      if (drv && typeof drv.is_online === "boolean") {
        setOnline(drv.is_online);
        localStorage.setItem(`driver_is_online_${user.id}`, String(drv.is_online));
      } else {
        setOnline(false);
        localStorage.setItem(`driver_is_online_${user.id}`, "false");
      }

      const finalName = prof?.full_name || drv?.full_name;
      if (finalName) {
        setName(finalName);
        localStorage.setItem(`driver_name_${user.id}`, finalName);
      }
    };

      loadDriverInfo();

      // Debounce e filtro para refletir alterações do Admin sem re-consultar a cada tick de GPS
      let debounceTimer: any = null;
      const debouncedLoadDriverInfo = (payload?: any) => {
        if (payload?.table === "delivery_drivers" && payload?.eventType === "UPDATE") {
          const oldD = payload.old;
          const newD = payload.new;
          if (oldD && newD && oldD.full_name === newD.full_name && oldD.is_online === newD.is_online) {
            return; // Apenas GPS mudou, não recarrega perfil
          }
        }
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          loadDriverInfo();
        }, 2000);
      };

      // Realtime listener para refletir alterações do Admin instantaneamente com ID único
      let ch: any = null;
      try {
        const chUnique = `${user.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        ch = supabase
          .channel(`driver-profile-sync-${chUnique}`)
          .on("postgres_changes", { event: "*", schema: "public", table: "profiles", filter: `id=eq.${user.id}` }, (p) => debouncedLoadDriverInfo(p))
          .on("postgres_changes", { event: "*", schema: "public", table: "profiles", filter: `user_id=eq.${user.id}` }, (p) => debouncedLoadDriverInfo(p))
          .on("postgres_changes", { event: "*", schema: "public", table: "delivery_drivers", filter: `user_id=eq.${user.id}` }, (p) => debouncedLoadDriverInfo(p))
          .subscribe();
      } catch (e) {
        console.warn("[Header] Falha ao assinar driver-profile-sync:", e);
      }

    return () => {
      clearTimeout(debounceTimer);
      if (ch) {
        try { supabase.removeChannel(ch); } catch {}
      }
    };
  }, [user]);

  useEffect(() => {
    return () => {
      if (locationWatchRef.current !== null && typeof navigator !== "undefined" && navigator.geolocation) {
        navigator.geolocation.clearWatch(locationWatchRef.current);
        locationWatchRef.current = null;
      }
    };
  }, []);

  function stopLocationTracking() {
    if (locationWatchRef.current === null || typeof navigator === "undefined" || !navigator.geolocation) return;
    navigator.geolocation.clearWatch(locationWatchRef.current);
    locationWatchRef.current = null;
  }

  function startLocationTracking() {
    if (!user || typeof navigator === "undefined" || !navigator.geolocation || locationWatchRef.current !== null) return;

    locationWatchRef.current = navigator.geolocation.watchPosition(
      async (pos) => {
        const isCurrentOnline = typeof window !== "undefined" && localStorage.getItem(`driver_is_online_${user.id}`) === "true";
        if (!isCurrentOnline) {
          stopLocationTracking();
          return;
        }

        const lat = Number(pos.coords?.latitude);
        const lng = Number(pos.coords?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

        const now = Date.now();
        const last = lastLocationUpdateRef.current;
        const timeDiff = now - last.time;

        // Limite de taxa: no máximo 1 update a cada 20 segundos, ou 10s se deslocamento > 35m
        const approxDist = Math.hypot(lat - last.lat, lng - last.lng);
        if (timeDiff < 20000 && (timeDiff < 10000 || approxDist < 0.00035)) {
          return;
        }

        lastLocationUpdateRef.current = { lat, lng, time: now };

        try {
          await supabase
            .from("delivery_drivers")
            .update({ latitude: lat, longitude: lng } as any)
            .eq("user_id", user.id);
        } catch (e) {
          console.warn("[GPS] Falha ao sincronizar posição:", e);
        }
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 },
    );
  }

  async function toggle(value: boolean) {
    if (!user) return;
    if (value) {
      if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
      startLocationTracking();
      if (Capacitor.isNativePlatform()) {
        DeliveryOverlay.setDriverOnlineStatus({ isOnline: true }).catch(() => {});
      }
    } else {
      stopLocationTracking();
      stopGlobalAudioAlert();
      if (Capacitor.isNativePlatform()) {
        DeliveryOverlay.setDriverOnlineStatus({ isOnline: false }).catch(() => {});
        DeliveryOverlay.cancelDeliveryNotification({ deliveryId: "" }).catch(() => {});
        DeliveryOverlay.dismissIncomingCall().catch(() => {});
        DeliveryOverlay.stopNativeAudio().catch(() => {});
        LocalNotifications.removeAllDeliveredNotifications().catch(() => {});
      }
    }
    setOnline(value);
    if (typeof window !== "undefined") {
      localStorage.setItem(`driver_is_online_${user.id}`, String(value));
      window.dispatchEvent(new CustomEvent("driver-status-changed", { detail: { isOnline: value, userId: user.id } }));
    }

    try {
      const attempt = async (payload: Record<string, boolean>) => {
        const r = await supabase
          .from("delivery_drivers")
          .update(payload as any)
          .eq("user_id", user.id)
          .select("id");
        return r;
      };

      let res = await attempt({ is_online: value, online: value });
      // Coluna "online" pode não existir neste banco
      if (res.error && (res.error as any).code === "42703") {
        res = await attempt({ is_online: value });
      }
      // Sessão expirada: renova e tenta de novo uma vez
      if (res.error && /jwt|401|expired|auth/i.test(res.error.message || "")) {
        await supabase.auth.refreshSession().catch(() => {});
        res = await attempt({ is_online: value });
      }
      // Cadastro antigo onde o id do motorista é o próprio user id
      if (!res.error && (!res.data || res.data.length === 0)) {
        const r2 = await supabase
          .from("delivery_drivers")
          .update({ is_online: value } as any)
          .eq("id", user.id);
        if (r2.error) res = r2 as any;
      }

      if (res.error) {
        console.warn("[Header] status sync error:", (res.error as any).code, res.error.message);
        throw res.error;
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      const lowerMsg = msg.toLowerCase();
      console.warn("Status update network warning:", msg);
      if (
        lowerMsg.includes("failed to fetch") ||
        lowerMsg.includes("load failed") ||
        lowerMsg.includes("networkerror") ||
        lowerMsg.includes("network") ||
        lowerMsg.includes("abort")
      ) {
        // Mantém o estado online no aparelho em caso de oscilação momentânea de 4G (incluindo iOS Safari "Load failed")
        return;
      }
      if (value) {
        stopLocationTracking();
        DeliveryOverlay.stopOverlay().catch(() => {});
      }
      toast.error("Não foi possível sincronizar o status. Tente novamente.");
      setOnline(!value);
      if (typeof window !== "undefined") {
        localStorage.setItem(`driver_is_online_${user.id}`, String(!value));
        window.dispatchEvent(new CustomEvent("driver-status-changed", { detail: { isOnline: !value, userId: user.id } }));
      }
    }
  }

  return (
    <header
      className="relative overflow-hidden rounded-b-[2rem] px-5 pb-14 text-white transition-all"
      style={{ 
        background: "var(--gradient-hero)",
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 1.25rem)"
      }}
    >
      {/* gold glow */}
      <div
        className="pointer-events-none absolute -top-24 right-[-30%] h-72 w-72 rounded-full opacity-30 blur-3xl"
        style={{ background: "var(--gradient-gold)" }}
        aria-hidden
      />
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-px"
        style={{ background: "linear-gradient(90deg, transparent, oklch(0.82 0.13 86 / 0.6), transparent)" }}
        aria-hidden
      />

      <div className="relative flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <span
            className="flex h-9 w-9 items-center justify-center rounded-full ring-1 ring-white/15"
            style={{ background: "oklch(0 0 0 / 0.4)" }}
          >
            <img src={iconPrimavera} alt="MT 24 Horas Express" className="h-6 w-6 object-contain" />
          </span>
          <div className="leading-tight">
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/60">
              MT 24 Horas Express
            </p>
            <p className="text-sm font-bold tracking-tight text-gold-gradient">
              Entregador
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <ThemeToggle variant="onPrimary" />
          <div className="flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 backdrop-blur">
            <span
              className={`h-1.5 w-1.5 rounded-full ${online ? "bg-emerald-400 shadow-[0_0_8px_currentColor]" : "bg-white/40"}`}
              aria-hidden
            />
            <span className="text-[11px] font-semibold uppercase tracking-wider text-white/85">
              {online ? "Online" : "Offline"}
            </span>
            <Switch checked={online} onCheckedChange={toggle} />
          </div>
        </div>
      </div>

      <div className="relative mt-6">
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-white/55">
          Bem-vindo de volta
        </p>
        <h1 className="mt-1 truncate font-display text-3xl font-bold tracking-tight">
          <span>Olá, </span><span className="text-gold-gradient">{name.split(" ")[0]}</span>
        </h1>
      </div>
    </header>
  );
}