import { m } from '#lib/paraglide/messages.js';
import { getEnv } from './env';

function bodyTooLarge(cause: unknown): boolean {
	if (!cause || typeof cause !== 'object') return false;
	if ('status' in cause && cause.status === 413) return true;
	return 'cause' in cause && cause.cause !== cause && bodyTooLarge(cause.cause);
}

export async function readFormData(
	request: Request
): Promise<{ form: FormData } | { error: string; status: 400 | 413 }> {
	try {
		return { form: await request.formData() };
	} catch (cause) {
		return bodyTooLarge(cause)
			? { status: 413, error: m.upload_body_too_large() }
			: { status: 400, error: m.upload_invalid() };
	}
}

export function uploadedFiles(form: FormData): File[] {
	return form
		.getAll('file')
		.filter((file): file is File => typeof file !== 'string' && !!file.name);
}

export function uploadFilesError(files: File[], evidence = false): string | null {
	if (files.some((file) => file.size > getEnv().maxEvidenceBytes)) return m.upload_file_too_large();
	if (evidence && files.some((file) => !/\.(pdf|png|jpe?g|webp)$/i.test(file.name)))
		return m.upload_unsupported_type();
	return null;
}

export async function readUploadFiles(
	request: Request,
	evidence = false
): Promise<{ files: File[] } | { error: string; status: 400 | 413 }> {
	const result = await readFormData(request);
	if ('error' in result) return result;
	const files = result.form.getAll('file');
	if (!files.length || files.some((file) => typeof file === 'string' || !file.name))
		return { status: 400, error: m.upload_select_files() };
	const uploads = files as File[];
	const error = uploadFilesError(uploads, evidence);
	return error ? { status: 400, error } : { files: uploads };
}
