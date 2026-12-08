import { redirect } from '@sveltejs/kit';

export function load({ params }) {
  throw redirect(307, `/?folder=review&doc=${encodeURIComponent(params.name)}`);
}
