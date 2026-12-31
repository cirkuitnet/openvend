import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/photo_view.dart';
import 'fix_control.dart';

/// One item: what keeps it from going up, where, and at the right what settles it.
class FixRow extends ConsumerWidget {
  const FixRow({super.key, required this.item});
  final ItemToFix item;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final wide = context.isWide;
    final photo = wide ? 64.0 : 56.0;
    return InkWell(
      onTap: () => context.go('/items/${item.id}'),
      child: Padding(
        padding: EdgeInsets.all(wide ? 16 : 12),
        child: Row(
          children: [
            ClipRRect(
              borderRadius: BorderRadius.circular(8),
              child: SizedBox.square(
                dimension: photo,
                child: PhotoView(item.coverPhotoUrl, thumbnail: photo),
              ),
            ),
            SizedBox(width: wide ? 16 : 12),
            Expanded(
              child: Column(
                spacing: 12,
                children: [
                  for (final (i, fix) in item.fixes.indexed)
                    Row(
                      children: [
                        Expanded(
                          child: _Problem(title: i == 0 ? item.title : null, fix: fix),
                        ),
                        const SizedBox(width: 12),
                        FixControl(item: item, fix: fix),
                      ],
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Problem extends ConsumerWidget {
  const _Problem({required this.title, required this.fix});
  final String? title;
  final Fix fix;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    final accounts = ref.watch(accountsProvider).value ?? const <Account>[];
    final where = {
      for (final a in fix.accounts)
        // They have to sign in there as this one.
        fix.accountUrl != null
            ? markets.fullAccount(a.marketplace, a.label)
            : markets.account(accounts, id: a.accountId, marketplace: a.marketplace, label: a.label),
    }.join(', ');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 2,
      children: [
        if (title case final title?)
          Text(
            title,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.25),
          ),
        Text(where, style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant, height: 1.35)),
        Text(
          problemText(fix),
          maxLines: 3,
          overflow: TextOverflow.ellipsis,
          style: context.text.bodyMedium?.copyWith(color: context.colors.error, height: 1.35),
        ),
      ],
    );
  }
}

/// "No price"
String problemText(Fix fix) => switch (fix.kind) {
  FixKind.photo => fix.message ?? 'No photo',
  FixKind.price => 'No price',
  FixKind.title => fix.titleMax == null ? 'Title is too long' : 'Title is over ${fix.titleMax} characters',
  FixKind.description => 'No description',
  FixKind.field => 'No ${fix.fields.first.label.toLowerCase()}',
  // With what the marketplace said, when it said something.
  FixKind.mayBeUp => fix.message == null ? 'May already be up' : 'May already be up. ${fix.message}',
  _ => fix.message ?? "Couldn't be listed",
};
