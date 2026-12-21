import { z } from 'zod';

export const Uuid = z.uuid();
export const Lat = z.number().min(-90).max(90);
export const Lng = z.number().min(-180).max(180);
export const LatLng = z.object({ lat: Lat, lng: Lng });

export const IdParams = z.object({ id: Uuid });
