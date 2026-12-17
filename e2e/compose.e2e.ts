import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';

const execFileAsync = promisify(execFile);

async function dataGit(...args: string[]) {
	const { stdout } = await execFileAsync('docker', [
		'compose',
		'exec',
		'-T',
		'app',
		'git',
		'-C',
		'/data',
		...args
	]);
	return stdout.trim();
}

async function expectWriterCommit() {
	expect(await dataGit('log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
		'Alice Read-write <alice@example.local>|comptes app <comptes@app.local>'
	);
}

async function signIn(page: Page, user: 'alice' | 'bob', destination = '/accounts') {
	await page.goto(destination);
	await expect(page).toHaveURL(/^https:\/\/auth\.comptes\.localhost:8443\//);
	const returnUrl = new URL(page.url()).searchParams.get('rd');
	expect(returnUrl).toBeTruthy();
	await page.locator('#username-textfield').fill(user);
	await page.locator('#password-textfield').fill(user);
	await page.locator('#sign-in-button').click();
	await expect(page).toHaveURL(returnUrl ?? '');
}

async function signOut(page: Page) {
	await page.getByRole('link', { name: 'Sign out', exact: true }).click();
	await expect(page.locator('#sign-in-button')).toBeVisible();
	await page.goto('/accounts');
	await expect(page.locator('#sign-in-button')).toBeVisible();
}

async function refusedAccountWrite(page: Page) {
	return page.evaluate(async () => {
		const response = await fetch('/accounts', {
			method: 'POST',
			body: new URLSearchParams({ name: 'Forbidden E2E account', source: 'manual' })
		});
		return response.status;
	});
}

async function createAccount(page: Page, name: string, source: 'manual' | 'ccp' | 'sumup') {
	await page.goto('/accounts');
	await page.locator('details:has(input[name="name"]) > summary').click();
	const form = page.locator('form:has(input[name="name"])');
	await form.locator('[name="name"]').fill(name);
	await form.locator('[name="source"]').selectOption(source === 'manual' ? 'manual' : 'csv');
	if (source !== 'manual') await form.locator('[name="csv_format"]').selectOption(source);
	await form.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
	return new URL(page.url()).pathname;
}

async function importStatement(
	page: Page,
	account: string | null,
	format: 'ccp' | 'sumup',
	options: {
		duplicate?: boolean;
		filename?: string;
		edit?: (contents: string) => string;
		confirm?: 'save' | 'import' | 'cancel';
	} = {}
) {
	await page.goto('/import');
	const selector = page.locator('[name="account_id"]');
	if (account) {
		await selector.selectOption({ label: `${account} (${format === 'ccp' ? 'CCP' : 'SumUp'})` });
	} else {
		await expect(selector).toHaveValue('');
	}
	const sample = fileURLToPath(
		new URL(`../src/lib/server/csv/testdata/${format}-sample.csv`, import.meta.url)
	);
	const input = page.locator('input[type="file"]');
	if (options.filename || options.edit) {
		const original = await readFile(sample, 'utf8');
		await input.setInputFiles({
			name: options.filename ?? `${format}-sample.csv`,
			mimeType: 'text/csv',
			buffer: Buffer.from(options.edit?.(original) ?? original)
		});
	} else await input.setInputFiles(sample);
	await page.getByRole('button', { name: 'Import', exact: true }).click();
	if (options.confirm) {
		await expect(page.getByRole('heading', { name: 'Confirm CSV import' })).toBeVisible();
		if (options.confirm === 'cancel') {
			await page.getByRole('link', { name: 'Cancel', exact: true }).click();
			await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeVisible();
			return;
		}
		await page
			.getByRole('button', {
				name: options.confirm === 'save' ? 'Import and save to account settings' : 'Import only',
				exact: true
			})
			.click();
	}
	await expect(
		page.getByRole('status').filter({
			hasText: options.duplicate ? 'This statement was already imported.' : 'Import completed.'
		})
	).toBeVisible();
}

test('signed-out redirect, read-only authorization and sign-out', async ({ page, baseURL }) => {
	await signIn(page, 'bob', '/accounts?e2e=return');
	await expect(page).toHaveURL(new URL('/accounts?e2e=return', baseURL).href);
	await expect(
		page.getByRole('heading', { level: 1, name: 'Accounts', exact: true })
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Switch to edit mode', exact: true })).toHaveCount(
		0
	);
	await expect(page.locator('form:has(input[name="name"])')).toHaveCount(0);
	expect(await refusedAccountWrite(page)).toBe(403);
	expect(
		await page.evaluate(async () => {
			const response = await fetch('/edit-mode', {
				method: 'POST',
				body: new URLSearchParams({ mode: 'on', return_to: '/accounts' })
			});
			return response.status;
		})
	).toBe(403);
	const profile = page.getByRole('link', { name: 'Profile & security', exact: true });
	await expect(profile).toHaveAttribute(
		'href',
		'https://auth.comptes.localhost:8443/settings/security'
	);
	await profile.click();
	await expect(page).toHaveURL('https://auth.comptes.localhost:8443/settings/security');
	await page.goto('/projects');
	await expect(
		page.getByRole('heading', { level: 1, name: 'Projects', exact: true })
	).toBeVisible();
	await signOut(page);
});

test('writer edit mode, account, transaction, allocation, large evidence and CSV deduplication', async ({
	page
}, testInfo) => {
	await signIn(page, 'alice');
	await expect(
		page.getByRole('button', { name: 'Switch to edit mode', exact: true })
	).toBeVisible();
	await expect(page.locator('form:has(input[name="name"])')).toHaveCount(0);
	expect(await refusedAccountWrite(page)).toBe(403);
	await page.getByRole('button', { name: 'Switch to edit mode', exact: true }).click();
	await expect(
		page.getByRole('button', { name: 'Return to read-only', exact: true })
	).toBeVisible();

	await page.goto('/projects');
	await page.locator('details:has(input[name="name"]) > summary').click();
	const projectForm = page.locator('form:has(input[name="name"])');
	await projectForm.locator('[name="name"]').fill('E2E community project');
	await projectForm.getByRole('button', { name: 'New project', exact: true }).click();
	await expect(
		page.getByRole('heading', { level: 1, name: 'E2E community project' })
	).toBeVisible();
	const projectUrl = new URL(page.url()).pathname;

	const accountUrl = await createAccount(page, 'E2E cash', 'manual');
	await expectWriterCommit();
	await page.getByText('New transaction', { exact: true }).click();
	const transactionForm = page.locator('form[action="?/add_transaction"]');
	await transactionForm.locator('[name="date"]').fill('2026-01-15');
	await transactionForm.locator('[name="amount"]').fill('12.34');
	await transactionForm.locator('[name="label"]').fill('E2E donation');
	await transactionForm.getByRole('button', { name: 'Create', exact: true }).click();
	await page.getByRole('link', { name: 'E2E donation', exact: true }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'E2E donation' })).toBeVisible();
	const transactionUrl = new URL(page.url()).pathname;
	const allocation = page.locator('form[action="?/add_project_allocation"]');
	await allocation.locator('[name="project_id"]').selectOption({ label: 'E2E community project' });
	await allocation.locator('[name="amount"]').fill('12.34');
	await allocation.getByRole('button').click();
	await expect(
		page.locator('#allocations').getByRole('link', { name: 'E2E community project' })
	).toBeVisible();
	await page.goto(projectUrl);
	await expect(page.getByRole('link', { name: 'E2E donation', exact: true })).toBeVisible();
	const projectRow = page.locator('tbody tr').filter({ hasText: 'E2E donation' });
	await expect(projectRow).toContainText('€12.34');
	await expect(projectRow.locator('input, select, textarea, form')).toHaveCount(0);
	await page.goto('/');
	await expect(page.locator('table, input[name="search"]')).toHaveCount(0);
	await expect(page.getByRole('link', { name: /Transactions/ })).toHaveCount(2);

	await page.goto(transactionUrl);
	const evidence = Buffer.alloc(2 * 1024 * 1024, ' ');
	evidence.write('%PDF-1.4\n');
	evidence.write('\n%%EOF\n', evidence.length - 7);
	const filename = 'e2e-large-evidence.pdf';
	const upload = page.locator('form[action="?/upload_evidence"]');
	await upload.locator('input[type="file"]').setInputFiles({
		name: filename,
		mimeType: 'application/pdf',
		buffer: evidence
	});
	await upload.locator('button').click();
	await expectWriterCommit();
	await expect(page.getByRole('link', { name: filename, exact: true })).toBeVisible();
	await page.goto('/documents');
	await expect(page.locator('tbody tr').filter({ hasText: filename })).toContainText('2.0 MB');
	const downloadUrl = await page
		.getByRole('link', { name: filename, exact: true })
		.getAttribute('href');
	expect(downloadUrl).toBeTruthy();
	expect(
		await page.evaluate(async (url) => {
			const response = await fetch(url);
			return { status: response.status, size: (await response.arrayBuffer()).byteLength };
		}, downloadUrl ?? '')
	).toEqual({ status: 200, size: evidence.length });

	await page.goto('/settings/rules');
	await page.getByRole('link', { name: 'New rule', exact: true }).click();
	const ruleEditor = page.locator('#rule-editor');
	await ruleEditor.locator('[name="name"]').fill('E2E cash classification');
	await ruleEditor.getByRole('button', { name: '+ Add condition', exact: true }).click();
	await ruleEditor.locator('[data-condition-leaf="label"] input').fill('VERSEMENT ESPECES');
	await ruleEditor.locator('[name="set_category_id"]').selectOption('ventes');
	await ruleEditor.getByRole('button', { name: 'Preview', exact: true }).click();
	await expect(
		page.getByRole('heading', { name: 'Matches 0 transactions', exact: true })
	).toBeVisible();
	await ruleEditor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(
		page.getByRole('heading', { name: 'E2E cash classification', exact: false })
	).toBeVisible();
	await expectWriterCommit();

	for (const [format, count] of [
		['ccp', 4],
		['sumup', 4]
	] as const) {
		const accountName = `E2E ${format}`;
		const csvAccountUrl = await createAccount(page, accountName, format);
		if (format === 'ccp') {
			const before = await dataGit('rev-parse', 'HEAD');
			await importStatement(page, accountName, format, { confirm: 'cancel' });
			expect(await dataGit('rev-parse', 'HEAD')).toBe(before);
		}
		await importStatement(page, accountName, format, { confirm: 'save' });
		await expectWriterCommit();
		const head = await dataGit('rev-parse', 'HEAD');
		await page.goto(csvAccountUrl);
		const rows = page.locator('tbody tr:has(a[href^="/transactions/"])');
		await expect(rows).toHaveCount(count);
		const originalRows = await rows.allTextContents();
		const originalLinks = await rows
			.locator('a[href^="/transactions/"]')
			.evaluateAll((links) => links.map((link) => link.getAttribute('href')));
		await importStatement(page, null, format, { duplicate: true, filename: 'renamed.csv' });
		expect(await dataGit('rev-parse', 'HEAD')).toBe(head);
		await page.goto(csvAccountUrl);
		await expect(rows).toHaveCount(count);
		expect(await rows.allTextContents()).toEqual(originalRows);
		expect(
			await rows
				.locator('a[href^="/transactions/"]')
				.evaluateAll((links) => links.map((link) => link.getAttribute('href')))
		).toEqual(originalLinks);
		await page.getByText('Edit account', { exact: true }).click();
		const editAccount = page.locator('form[action="?/update"]');
		await expect(editAccount.locator('[name="csv_format"]')).toHaveValue(format);
		await expect(
			editAccount.locator(
				format === 'ccp' ? '[name="sumup_emails"]' : '[name="ccp_account_number"]'
			)
		).toHaveCount(0);
		if (format === 'ccp') {
			await expect(editAccount.locator('[name="ccp_account_number"]')).toHaveValue('****1234');
			await editAccount.locator('[name="upload_groups"]').fill('comptes-readonly');
			const response = page.waitForResponse(
				(res) => res.request().method() === 'POST' && new URL(res.url()).pathname === csvAccountUrl
			);
			await editAccount.getByRole('button', { name: 'Save', exact: true }).click();
			expect((await response).ok()).toBe(true);
			await page.getByRole('link', { name: 'VERSEMENT ESPECES', exact: true }).click();
			await expect(page).toHaveURL(/\/transactions\/e2e-ccp\//);
			const csvTransactionUrl = new URL(page.url()).pathname;
			const edit = page.locator('form[action="?/save"]');
			const category = edit.locator('select[name="category_id"]');
			await expect(category).toHaveValue('ventes');
			await expect(
				edit.getByRole('link', { name: 'By rule: E2E cash classification', exact: true })
			).toBeVisible();
			await category.selectOption('dons');
			await edit.getByRole('button', { name: 'Save', exact: true }).click();
			await expect(category).toHaveValue('dons');
			await expect(edit.getByText('Set manually', { exact: false })).toBeVisible();
			await page
				.getByRole('link', { name: 'Create rule from this transaction', exact: true })
				.click();
			await expect(ruleEditor.locator('[data-condition-leaf="label"] input')).toHaveValue(
				'VERSEMENT ESPECES'
			);
			await expect(
				ruleEditor.locator('[data-condition-leaf="account_id"] select').last()
			).toHaveValue(csvAccountUrl.split('/').pop()!);
			await expect(
				ruleEditor.locator('[data-condition-leaf="direction"] select').last()
			).toHaveValue('in');
			await expect(ruleEditor.locator('[name="set_category_id"]')).toHaveValue('dons');
			await ruleEditor.getByRole('button', { name: 'Preview', exact: true }).click();
			await expect(
				page.getByRole('heading', { name: 'Matches 1 transactions', exact: true })
			).toBeVisible();
			await expect(page.locator('#preview')).toContainText('Set manually — not affected');
			await page.goto(csvTransactionUrl);
			await edit.getByRole('button', { name: 'Reset to automatic', exact: true }).click();
			await expect(category).toHaveValue('ventes');
			await expect(
				edit.getByRole('link', { name: 'By rule: E2E cash classification', exact: true })
			).toBeVisible();
			await expect(
				edit.getByRole('button', { name: 'Reset to automatic', exact: true })
			).toHaveCount(0);
			await expectWriterCommit();
		}
	}

	await page.goto(accountUrl);
	await page.getByRole('button', { name: 'Return to read-only', exact: true }).click();
	await expect(
		page.getByRole('button', { name: 'Switch to edit mode', exact: true })
	).toBeVisible();
	await expect(page.locator('form[action="?/add_transaction"]')).toHaveCount(0);
	expect(await refusedAccountWrite(page)).toBe(403);
	await signOut(page);
	await signIn(page, 'bob', '/import');
	await expect(page.locator('[name="account_id"] option')).toHaveText(['Auto', 'E2E ccp (CCP)']);
	await expect(page.getByRole('button', { name: 'Switch to edit mode', exact: true })).toHaveCount(
		0
	);
	const beforeUpload = await dataGit('rev-parse', 'HEAD');
	const ccpAccountId = await page
		.locator('[name="account_id"] option')
		.nth(1)
		.getAttribute('value');
	const ccpAccountUrl = `/accounts/${ccpAccountId}`;
	await importStatement(page, null, 'ccp', {
		edit: (csv) => csv.replace('02/10/2026', '03/10/2026').replace('2 748,53', '2 800,00')
	});
	expect(await dataGit('rev-parse', 'HEAD')).not.toBe(beforeUpload);
	expect(await refusedAccountWrite(page)).toBe(403);
	await page.goto(ccpAccountUrl);
	const checkpoints = page.locator('#checkpoints');
	const referenceRow = checkpoints.getByRole('row').filter({ hasText: 'Balance anchor' });
	await expect(referenceRow).toContainText('2 Oct 2026');
	await checkpoints.getByText('Other checkpoints (1)').click();
	const newer = checkpoints.getByRole('row').filter({ hasText: '3 Oct 2026' });
	await expect(newer).toBeVisible();
	await expect(newer).toContainText('Mismatch');
	const newerFile = await newer.locator('[title$=".csv"]').getAttribute('title');
	const selection = await page.request.post(`${ccpAccountUrl}?/set_reference_checkpoint`, {
		headers: { origin: new URL(page.url()).origin },
		form: { checkpoint_id: `statement:${newerFile}` }
	});
	expect(selection.status()).toBe(403);
	await expect(checkpoints.getByRole('button', { name: 'Use as reference' })).toHaveCount(0);
	await signOut(page);

	await signIn(page, 'alice', ccpAccountUrl);
	await page.getByRole('button', { name: 'Switch to edit mode', exact: true }).click();
	await expect(referenceRow).toContainText('2 Oct 2026');
	await checkpoints.getByText('Other checkpoints (1)').click();
	await checkpoints.scrollIntoViewIfNeeded();
	await page.screenshot({ path: testInfo.outputPath('csv-checkpoint-reference.png') });
	await newer.getByRole('button', { name: 'Use as reference' }).click();
	await expect(referenceRow).toContainText('3 Oct 2026');
	await newer.getByRole('button', { name: 'Ignore', exact: true }).click();
	await expect(referenceRow).toContainText('2 Oct 2026');
	await checkpoints.getByText('Other checkpoints (1)').click();
	await expect(newer.getByRole('cell', { name: 'Ignored · +€51.47', exact: true })).toBeVisible();
	await expect(newer.getByRole('cell', { name: '€2,748.53', exact: true })).toBeVisible();
	await expect(page.locator('#account-issues')).toHaveCount(0);
	await checkpoints.scrollIntoViewIfNeeded();
	await page.screenshot({ path: testInfo.outputPath('ignored-checkpoint-difference.png') });
	await signOut(page);
});

test('adds, warns about and manually replaces a pending bank transaction', async ({ page }) => {
	await signIn(page, 'alice');
	await page.getByRole('button', { name: 'Switch to edit mode', exact: true }).click();
	const accountName = 'E2E pending checking';
	const accountUrl = await createAccount(page, accountName, 'ccp');
	await page.getByText('New pending transaction', { exact: true }).click();
	const form = page.locator('form[action="?/add_transaction"]');
	await form.locator('[name="date"]').fill('2026-09-28');
	await form.locator('[name="amount"]').fill('57.90');
	await form.locator('[name="label"]').fill('Temporary deposit');
	await form.locator('[name="notes"]').fill('Keep this note');
	await form.getByRole('button', { name: 'Create', exact: true }).click();
	const pending = page.getByRole('link', { name: 'Temporary deposit', exact: true });
	await expect(pending.locator('..')).toContainText('Pending');
	await pending.click();
	await expect(page.getByText('No eligible bank transaction', { exact: false })).toBeVisible();
	await importStatement(page, accountName, 'ccp', {
		confirm: 'import',
		edit: (csv) => csv.replace('****1234', '****5678')
	});
	await page.goto('/warnings');
	const warning = page.locator('article').filter({ hasText: 'Temporary deposit' });
	await warning.getByRole('link', { name: 'Pending transaction to reconcile' }).click();
	const field = page.getByRole('combobox', { name: 'Bank transaction', exact: true });
	const option = field.locator('option').nth(1);
	await expect(option).toContainText('57.90');
	const bankId = await option.getAttribute('value');
	await field.selectOption(bankId!);
	await page.getByRole('button', { name: 'Replace pending transaction', exact: true }).click();
	await expect(page).toHaveURL(new RegExp(encodeURIComponent(bankId!) + '$'));
	await expect(page.getByRole('heading', { name: 'Temporary deposit' })).toHaveCount(0);
	await expect(page.locator('dd').filter({ hasText: 'Keep this note' })).toBeVisible();
	await expectWriterCommit();
	await page.goto(accountUrl);
	await expect(pending).toHaveCount(0);
	await page.goto('/warnings');
	await expect(warning).toHaveCount(0);
});

test('transaction pagination and internal-transfer selections, allocation movement and responsive layout', async ({
	page,
	baseURL
}, testInfo) => {
	await signIn(page, 'alice');
	await page.getByRole('button', { name: 'Switch to edit mode', exact: true }).click();
	await page.goto('/projects');
	await page.locator('details:has(input[name="name"]) > summary').click();
	const projectForm = page.locator('form:has(input[name="name"])');
	await projectForm.locator('[name="name"]').fill('E2E transfer allocation');
	await projectForm.getByRole('button', { name: 'New project', exact: true }).click();
	await expect(
		page.getByRole('heading', { level: 1, name: 'E2E transfer allocation' })
	).toBeVisible();
	const projectId = new URL(page.url()).pathname.split('/').at(-1)!;
	const cash = await createAccount(page, 'E2E pagination cash', 'manual');
	const bank = await createAccount(page, 'E2E pagination bank', 'manual');
	for (const [account, count, amount, date] of [
		[cash, 26, '10.00', '2026-11-01'],
		[bank, 2, '-10.00', '2026-11-02']
	] as const) {
		for (let index = 0; index < count; index++) {
			const response = await page.request.post(account + '?/add_transaction', {
				headers: { origin: baseURL! },
				form: {
					date,
					amount,
					label: `E2E pagination ${account === bank ? 'bank' : 'cash'} ${index}`
				}
			});
			expect(response.ok()).toBe(true);
		}
	}
	await page.goto(cash + '?limit=25');
	const rows = page.locator('tbody tr:has(a[href^="/transactions/"])');
	await expect(rows).toHaveCount(25);
	const pager = page.getByRole('navigation', { name: 'Transaction pages' });
	await pager.getByRole('link', { name: 'Next', exact: true }).click();
	await expect(rows).toHaveCount(1);
	await pager.getByRole('combobox').selectOption('50');
	await expect(rows).toHaveCount(26);
	expect(new URL(page.url()).searchParams.has('offset')).toBe(false);
	await page.goto('/transfers?pool_search=E2E+pagination&pool_limit=25');
	const creator = page.locator('#transfer-create');
	await creator.locator(':scope > summary').click();
	await creator
		.locator('label')
		.filter({ hasText: 'E2E pagination bank 0' })
		.getByRole('checkbox')
		.check();
	await expect(creator).toContainText('1 selected transactions');
	await creator.getByRole('link', { name: 'Next', exact: true }).click();
	await expect(creator.getByRole('checkbox')).toHaveCount(3);
	await expect(creator).toContainText('1 selected transactions');
	await creator.getByRole('checkbox').first().check();
	await expect(creator).toContainText('2 selected transactions');
	const refs = await creator
		.locator('input[name="members"]')
		.evaluateAll((inputs) =>
			inputs.map((input) => JSON.parse((input as HTMLInputElement).value) as [string, string])
		);
	for (const [account, id] of refs) {
		const response = await page.request.post(
			`/transactions/${account}/${id}?/add_project_allocation`,
			{
				headers: { origin: baseURL! },
				form: {
					project_id: projectId,
					amount: account === bank.split('/').at(-1) ? '-10.00' : '10.00'
				}
			}
		);
		expect(response.ok()).toBe(true);
	}
	await creator
		.getByRole('button', { name: 'Create an internal transfer group', exact: true })
		.click();
	await expect(
		page.locator('section').filter({ hasText: 'Internal transfer groups' })
	).toContainText('Amount moved');
	await page.locator('section details > summary').click();
	const allocationRow = page.locator('tbody tr').filter({ hasText: 'E2E transfer allocation' });
	await expect(allocationRow).toContainText('€10.00');
	await expect(allocationRow).toContainText('€0.00');
	await expect(creator).toContainText('0 selected transactions');
	await creator.locator(':scope > summary').click();
	await page.screenshot({ path: testInfo.outputPath('transfers-desktop.png'), fullPage: true });
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.locator('aside')).not.toBeInViewport();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
		true
	);
	await expect(allocationRow).toBeVisible();
	await page.screenshot({ path: testInfo.outputPath('transfers-mobile.png'), fullPage: true });
	await creator.locator(':scope > summary').click();
	await creator
		.locator('label')
		.filter({ hasText: 'E2E pagination bank 1' })
		.getByRole('checkbox')
		.check();
	await creator
		.locator('label')
		.filter({ hasText: 'E2E pagination cash' })
		.getByRole('checkbox')
		.first()
		.check();
	await expect(creator).toContainText('2 selected transactions');
	await creator
		.getByRole('button', { name: 'Create an internal transfer group', exact: true })
		.click();
	await expect(creator).toContainText('0 selected transactions');
	await expect(page.locator('section').getByText('Balanced', { exact: true })).toHaveCount(2);
});

test('checkpoint history is collapsed and warning links reveal the affected checkpoint', async ({
	page
}, testInfo) => {
	await signIn(page, 'alice');
	await page.getByRole('button', { name: 'Switch to edit mode', exact: true }).click();
	const accountUrl = await createAccount(page, 'E2E checkpoint warnings', 'manual');
	const panel = page.locator('#checkpoints');
	for (const [date, balance] of [
		['2026-11-01', '90'],
		['2026-11-02', '100']
	]) {
		await panel.locator('details:has(form) > summary').click();
		const form = panel.locator('form:has([name="balance"])');
		await form.locator('[name="date"]').fill(date);
		await form.locator('[name="balance"]').fill(balance);
		await form.getByRole('button', { name: 'Add checkpoint', exact: true }).click();
		await expect(panel.locator('tbody tr:visible')).toHaveCount(1);
	}
	const history = panel.locator('details:has(table)');
	await expect(history).not.toHaveAttribute('open', '');
	await expect(panel.locator('tbody tr:visible')).toContainText('1 Nov 2026');
	await expect(history.getByText('Other checkpoints (1)')).toBeVisible();
	await page.getByRole('link', { name: 'Warnings', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Warnings', exact: true })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Warnings', exact: true })).toHaveAttribute(
		'aria-current',
		'page'
	);
	const warning = page.locator('article').filter({ hasText: 'E2E checkpoint warnings' });
	await expect(warning).toHaveCount(1);
	await expect(warning).toContainText('2 Nov 2026');
	await expect(warning).toContainText('10.00');
	await page.screenshot({
		path: testInfo.outputPath('warnings-desktop.png'),
		fullPage: true,
		animations: 'disabled'
	});
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
		true
	);
	await page.screenshot({
		path: testInfo.outputPath('warnings-mobile.png'),
		fullPage: true,
		animations: 'disabled'
	});
	await warning.getByRole('link', { name: 'Checkpoint mismatch', exact: true }).click();
	await expect(page).toHaveURL(new RegExp(accountUrl));
	await expect(history).toHaveAttribute('open', '');
	await expect(panel.locator('tbody tr:visible')).toHaveCount(2);
	await page.goto(accountUrl);
	await expect(history).not.toHaveAttribute('open', '');
	await expect(panel.locator('tbody tr:visible')).toHaveCount(1);
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.screenshot({
		path: testInfo.outputPath('checkpoints-desktop.png'),
		fullPage: true,
		animations: 'disabled'
	});
});

test.describe('browser language', () => {
	test.use({ locale: 'fr-CH' });
	test('defaults to French from the browser and persists an explicit English choice', async ({
		page
	}) => {
		await signIn(page, 'bob');
		await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
		await expect(page.getByRole('heading', { name: 'Comptes', exact: true })).toBeVisible();
		await page.getByRole('link', { name: 'Avertissements', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Avertissements', exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'English', exact: true }).click();
		await expect(page.locator('html')).toHaveAttribute('lang', 'en');
		await expect(page.getByRole('heading', { name: 'Warnings', exact: true })).toBeVisible();
		await page.reload();
		await expect(page.locator('html')).toHaveAttribute('lang', 'en');
		await page.goto('/accounts');
		await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible();
	});
});
