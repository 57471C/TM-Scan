import { redirect } from '@sveltejs/kit';

export function load({ params }) {
  throw redirect(303, `/?folder=templates&flow=${encodeURIComponent(params.id)}`);
}
