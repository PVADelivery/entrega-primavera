DROP POLICY IF EXISTS "Regions readable by authenticated" ON public.regions;
CREATE POLICY "Active regions readable by authenticated" ON public.regions
FOR SELECT TO authenticated
USING (is_active = true);