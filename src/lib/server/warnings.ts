import { transactionText } from '#lib/labels.ts';
import {
	listAccountsWithTotals,
	listAmbiguousThirdPartyTransactions,
	listIssues,
	listOverduePendingTransactions,
	listThirdPartiesWithCounts,
	listTransferGroups
} from '#lib/server/queries.ts';

export interface WarningRow {
	id: string;
	kind:
		| 'transfer_balance'
		| 'transfer_allocations'
		| 'transfer_category'
		| 'transfer_third_party'
		| 'third_party_ambiguous'
		| 'checkpoint'
		| 'pending_transaction'
		| 'import';
	subject: string | null;
	href: string;
	detail?: string;
	date?: string;
	difference_cents?: number;
}

export async function listWarnings(): Promise<WarningRow[]> {
	const [accounts, groups, pending, issues, parties, ambiguous] = await Promise.all([
		listAccountsWithTotals(),
		listTransferGroups(),
		listOverduePendingTransactions(),
		listIssues(),
		listThirdPartiesWithCounts(),
		listAmbiguousThirdPartyTransactions()
	]);
	const names = Object.fromEntries(accounts.map((account) => [account.account_id, account.name]));
	const warnings: WarningRow[] = [];
	for (const group of groups) {
		const subject = [
			...new Set(group.members.map((item) => names[item.account_id] ?? item.account_id))
		].join(' ↔ ');
		const href = `/transfers?search=${encodeURIComponent(group.id)}#transfer-${encodeURIComponent(group.id)}`;
		if (!group.balanced)
			warnings.push({
				id: `transfer:${group.id}`,
				kind: 'transfer_balance',
				subject,
				href,
				difference_cents: group.total_cents
			});
		for (const project of group.project_totals.filter((item) => item.amount_cents !== 0))
			warnings.push({
				id: `allocation:${group.id}:${project.project_id}`,
				kind: 'transfer_allocations',
				subject,
				href,
				detail: project.name,
				difference_cents: project.amount_cents
			});
		for (const member of group.members.filter((item) => item.category_id))
			warnings.push({
				id: `category:${member.account_id}:${member.id}`,
				kind: 'transfer_category',
				subject: names[member.account_id] ?? member.account_id,
				href: `/transactions/${member.account_id}/${member.id}`,
				detail: `${transactionText(member)} · ${member.category_name ?? member.category_id}`,
				date: member.date
			});
		for (const member of group.members.filter((item) => item.third_party_id))
			warnings.push({
				id: `third_party:${member.account_id}:${member.id}`,
				kind: 'transfer_third_party',
				subject: names[member.account_id] ?? member.account_id,
				href: `/transactions/${member.account_id}/${member.id}`,
				detail: `${transactionText(member)} · ${member.third_party_name ?? member.third_party_id}`,
				date: member.date
			});
	}
	const partyNames = Object.fromEntries(parties.map((party) => [party.id, party.name]));
	for (const transaction of ambiguous)
		warnings.push({
			id: `third_party_ambiguous:${transaction.account_id}:${transaction.id}`,
			kind: 'third_party_ambiguous',
			subject: transaction.account_name,
			href: `/transactions/${transaction.account_id}/${transaction.id}`,
			detail: [
				transactionText(transaction),
				...transaction.party_ids.map((id) => partyNames[id] ?? id)
			].join(' · '),
			date: transaction.date
		});
	for (const account of accounts)
		for (const checkpoint of account.checkpoints)
			if (!checkpoint.ignored && checkpoint.difference_cents !== 0)
				warnings.push({
					id: `checkpoint:${account.account_id}:${checkpoint.id}`,
					kind: 'checkpoint',
					subject: account.name,
					href: `/accounts/${account.account_id}?checkpoint=${encodeURIComponent(checkpoint.id)}#checkpoints`,
					date: checkpoint.date,
					detail: checkpoint.statement_file ?? checkpoint.note,
					difference_cents: checkpoint.difference_cents
				});
	for (const transaction of pending)
		warnings.push({
			id: `pending:${transaction.account_id}:${transaction.id}`,
			kind: 'pending_transaction',
			subject: transaction.account_name,
			href: `/transactions/${transaction.account_id}/${transaction.id}`,
			detail: transactionText(transaction),
			date: transaction.date
		});
	for (const issue of issues)
		warnings.push({
			id: `import:${issue.id}`,
			kind: 'import',
			subject: issue.account_id ? (names[issue.account_id] ?? issue.account_id) : null,
			href: issue.account_id ? `/accounts/${issue.account_id}#account-issues` : '/import',
			detail: [issue.source_file, issue.message].filter(Boolean).join(' · ')
		});
	return warnings;
}
