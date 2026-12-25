import { z } from "zod";

export const riderLocationSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  sequence: z.number().int().safe().positive()
}).strict();

export type RiderLocationInput = z.infer<typeof riderLocationSchema>;
'@ | Set-Content -Encoding utf8 .\src\modules\riders\location.validation.ts'