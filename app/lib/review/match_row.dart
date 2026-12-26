import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/photo_view.dart';
import '../widgets/round_tick.dart';
import 'match_actions.dart';
import 'match_details.dart';

/// One match: both photos, what they are and where, and why they look alike. Tap for more.
class MatchRow extends ConsumerWidget {
  const MatchRow({super.key, required this.match, required this.ticked, required this.onTick});
  final Match match;
  final bool ticked;
  final ValueChanged<bool> onTick;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final wide = context.isWide;
    final markets = ref.watch(marketsProvider);
    final from = match.from;
    final item = match.items.firstOrNull;
    final reason = Text(matchReason(match), style: wide ? _wideSmall(context) : context.text.bodySmall);
    return InkWell(
      onTap: () => showMatchDetails(context, match),
      child: Padding(
        padding: EdgeInsets.fromLTRB(wide ? 8 : 2, 12, wide ? 12 : 14, 12),
        child: Row(
          children: [
            if (item == null)
              SizedBox(width: wide ? 12 : 14)
            else
              RoundTick(value: ticked, onChanged: onTick, label: 'Link ${from.title}'),
            for (final side in [from, ?item]) ...[_Photo(side.photoUrl, wide ? 64 : 56), const SizedBox(width: 6)],
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 2,
                children: [
                  if (item == null || sameTitle(from.title, item.title))
                    _Named(
                      from.title,
                      {
                        for (final side in [from, ?item]) whereListed(side, markets),
                      }.join(' · '),
                    )
                  else
                    for (final side in [from, item]) _Named(side.title, whereListed(side, markets)),
                  if (!wide) reason,
                ],
              ),
            ),
            if (wide) ...[
              const SizedBox(width: 16),
              reason,
              const SizedBox(width: 4),
              AsyncButton(
                label: item == null ? 'New item' : 'Different',
                kind: ButtonKind.text,
                onPressed: () => separateMatch(context, from, item?.id),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Photo extends StatelessWidget {
  const _Photo(this.url, this.size);
  final String? url;
  final double size;

  @override
  Widget build(BuildContext context) => ClipRRect(
    borderRadius: BorderRadius.circular(8),
    child: SizedBox.square(
      dimension: size,
      child: PhotoView(url, thumbnail: size),
    ),
  );
}

class _Named extends StatelessWidget {
  const _Named(this.title, this.where);
  final String title;
  final String where;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(
        title,
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        style: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600, height: 1.25),
      ),
      Text(where, style: context.isWide ? _wideSmall(context) : context.text.bodySmall),
    ],
  );
}

TextStyle? _wideSmall(BuildContext context) =>
    context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant, height: 1.35);

/// Why the two look alike.
String matchReason(Match m) => switch (m.reasons) {
  [] => 'No match',
  final r when r.contains(DuplicateReason.photo) => 'Same photo',
  // Items only count as alike by their titles when those, their sizes and prices are the same.
  _ when m.from.kind == MatchKind.item => 'Same title',
  _ => 'Similar title',
};

/// "Facebook $65 · eBay $69"
String whereListed(MatchSide side, Markets markets) => [
  if (side.listings.isEmpty) 'Not listed ${money(side.priceCents, side.currency)}',
  for (final l in side.listings) '${markets.name(l.marketplace)} ${money(l.priceCents, l.currency)}',
  if (side.sold) 'Sold',
].join(' · ');

/// Apart from capitals and punctuation.
bool sameTitle(String a, String b) => _plain(a) == _plain(b);
String _plain(String title) => title.toLowerCase().replaceAll(RegExp(r'[^\p{L}\p{N}]+', unicode: true), ' ').trim();
