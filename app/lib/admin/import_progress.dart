import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/info_tip.dart';

String _count(int n) => NumberFormat.decimalPattern().format(n);

/// How far along the first import of an account is. Copying the details takes days when there are
/// thousands of listings, because OpenVend goes easy on marketplaces without an API.
class ImportProgressView extends ConsumerWidget {
  const ImportProgressView(this.account, this.progress, {super.key});
  final Account account;
  final AccountImportProgress progress;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final p = progress;
    // The marketplace's own number, where it gives one.
    final total = (account.listingEstimate ?? 0) > p.scanned ? account.listingEstimate : null;
    final paused = account.status != AccountStatus.connected;
    return Padding(
      padding: const EdgeInsets.only(top: 14, right: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 6,
        children: [
          if (p.importing) ...[
            Text(
              total == null
                  ? 'First import: ${_count(p.scanned)} listings read so far'
                  : 'First import: ${_count(p.scanned)} of ${_count(total)} listings read',
              style: context.text.titleSmall,
            ),
            if (p.running) _Bar(total == null ? null : p.scanned / total, 'First import'),
            if (p.unconfirmed && !p.running && !paused) ...[
              TipTitle(
                'Is that all of them?',
                "The list ended there, but it may have stopped loading. Until that's clear, nothing new goes up on this account.",
                style: context.text.bodyMedium,
              ),
              AsyncButton(
                label: "Yes, that's all",
                kind: ButtonKind.outlined,
                onPressed: () async {
                  await ref
                      .read(apiProvider)
                      .accounts
                      .updateAccount(id: account.id, body: const UpdateAccountRequest(allListingsRead: true));
                  ref.invalidate(accountsProvider);
                },
              ),
            ],
            Text(_when(p, paused), style: context.text.bodySmall),
          ],
          if (p.detailsLeft > 0) ...[
            TipTitle(
              'Details copied: ${_count(p.detailsRead)} of ${_count(p.detailsRead + p.detailsLeft)} listings',
              'The import only sees titles, prices and covers. OpenVend then opens each listing once, slowly, for its '
                  'description, other photos and condition. It fills in what is empty and never changes what you wrote.',
              style: context.text.titleSmall,
            ),
            _Bar(p.detailsRead / (p.detailsRead + p.detailsLeft), 'Details copied'),
            Text(_details(p, paused), style: context.text.bodySmall),
          ],
          if (p.photosLeft > 0)
            Text(
              [
                '${plural(p.photosLeft, 'photo')} left to download',
                if (p.photosDoneAt != null) ', ready ${_photosReady(p.photosDoneAt!)}',
                if (paused) ', paused with the account',
              ].join(),
              style: context.text.bodySmall,
            ),
        ],
      ),
    );
  }

  static String _when(AccountImportProgress p, bool paused) {
    if (paused) return 'Stopped with the account. It goes on from here once the account is back.';
    final done = p.finishAt == null ? null : 'Done ${dayFromNow(p.finishAt!)}';
    // 0: all in one visit.
    final pace = p.listingsPerDay == 0 ? null : 'up to ${_count(p.listingsPerDay)} more a day';
    if (p.running) return ['Reading now', ?done, ?pace].join(', ');
    final next = p.nextAt;
    return [
      ?done,
      ?pace,
      if (next != null) 'next ${_soon(next) ? 'any minute' : dateTime(next)}',
    ].join(', ').replaceFirstMapped(RegExp('^[a-z]'), (m) => m[0]!.toUpperCase());
  }

  String _details(AccountImportProgress p, bool paused) {
    if (paused) return 'Stopped with the account. It goes on from here once the account is back.';
    return [
      if (p.detailsRunning) 'Reading now',
      if (p.detailsDoneAt != null) '${p.detailsRunning ? 'done' : 'Done'} ${dayFromNow(p.detailsDoneAt!)}',
      'up to ${_count(account.detailsPerDay ?? 0)} a day',
    ].join(', ');
  }

  static bool _soon(DateTime d) => d.difference(DateTime.now()) < const Duration(minutes: 5);

  static String _photosReady(DateTime d) {
    final minutes = d.difference(DateTime.now()).inMinutes;
    if (minutes < 60) return 'in about ${plural(minutes < 1 ? 1 : minutes, 'minute')}';
    return 'in about ${plural((minutes / 60).round(), 'hour')}';
  }
}

class _Bar extends StatelessWidget {
  const _Bar(this.value, this.label);
  final double? value;
  final String label;

  @override
  Widget build(BuildContext context) => LinearProgressIndicator(
    value: value,
    minHeight: 8,
    borderRadius: BorderRadius.circular(4),
    color: context.stickers.live,
    backgroundColor: context.stickers.idle,
    semanticsLabel: label,
  );
}
