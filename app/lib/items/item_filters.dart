import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../bulk/renew.dart';
import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/money_field.dart';
import 'item_view.dart';
import 'tags_dialogs.dart';

const _sorts = <(ItemSort?, String)>[
  (null, 'Newest first'),
  (ItemSort.oldest, 'Listed longest ago'),
  (ItemSort.newest, 'Listed most recently'),
  (ItemSort.priceLow, 'Lowest price'),
  (ItemSort.priceHigh, 'Highest price'),
];

/// "None" in the marketplace filter: items that aren't live anywhere.
const _nowhere = 'none';

const _ages = <((int?, int?), String)>[
  ((null, null), 'Any time'),
  ((null, 7), 'Up to a week'),
  ((null, 30), 'Up to 30 days'),
  ((30, null), '30 days or more'),
  ((60, null), '60 days or more'),
  ((90, null), '90 days or more'),
  ((180, null), '180 days or more'),
];

String _missingLabel(ItemMissing m) => switch (m) {
  ItemMissing.photos => 'No photos',
  ItemMissing.price => 'No price',
  ItemMissing.description => 'No description',
  ItemMissing.sku => 'No SKU',
  ItemMissing.betterPhotos => 'Dark or blurry photos',
  _ => m.toJson(),
};

String _marketplaceLabel(String id, Markets markets) =>
    id == _nowhere ? 'Not listed anywhere' : 'On ${markets.name(id)}';

String _ageLabel(int? min, int? max) => switch ((min, max)) {
  (final min?, null) => '$min days or more',
  (null, final max?) => 'Up to ${plural(max, 'day')}',
  _ => '$min to $max days',
};

String _sortLabel(ItemSort? sort, {required bool searching}) =>
    sort == null && searching ? 'Best match' : _sorts.firstWhere((s) => s.$1 == sort, orElse: () => _sorts.first).$2;

Future<void> _open(BuildContext context) => showDialog<void>(context: context, builder: (_) => const _FiltersDialog());

/// Next to the search: order, filters, tags, and how items are shown. A dot says some of it is on.
class FiltersButton extends ConsumerWidget {
  const FiltersButton({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => IconButton(
    tooltip: 'Filters',
    onPressed: () => _open(context),
    icon: Badge(
      smallSize: 9,
      isLabelVisible: ref.watch(itemsQueryProvider.select((q) => q.narrowed)),
      backgroundColor: context.colors.primary,
      child: Icon(Icons.tune, semanticLabel: ref.watch(itemsQueryProvider.select((q) => q.narrowed)) ? 'On' : null),
    ),
  );
}

/// What is filtered by right now, each with a way to drop it.
class ActiveFilters extends ConsumerWidget {
  const ActiveFilters({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final query = ref.watch(itemsQueryProvider);
    final f = query.filters;
    final notifier = ref.read(itemsQueryProvider.notifier);
    void set(ItemFilters next) => notifier.setFilters(next);
    Widget chip(String label, ItemFilters without) => InputChip(
      label: Text(label),
      onPressed: () => _open(context),
      onDeleted: () => set(without),
      deleteButtonTooltipMessage: 'Remove filter',
    );
    String price(int cents) => money(cents, null);
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (query.sort case final sort?)
          InputChip(
            avatar: const Icon(Icons.swap_vert, size: 18),
            label: Text(_sortLabel(sort, searching: false)),
            onPressed: () => _open(context),
            onDeleted: () => notifier.setSort(null),
            deleteButtonTooltipMessage: 'Back to the usual order',
          ),
        if (query.tag case final tag?)
          InputChip(
            avatar: const Icon(Icons.label_outline, size: 18),
            label: Text(tag),
            onPressed: () => _open(context),
            onDeleted: () => notifier.setTag(null),
            deleteButtonTooltipMessage: 'Show all tags',
          ),
        if (f.minPriceCents != null || f.maxPriceCents != null)
          chip(
            switch ((f.minPriceCents, f.maxPriceCents)) {
              (final min?, null) => '${price(min)} or more',
              (null, final max?) => 'Up to ${price(max)}',
              (final min, final max) => '${price(min!)} to ${price(max!)}',
            },
            (
              minPriceCents: null,
              maxPriceCents: null,
              marketplace: f.marketplace,
              minDays: f.minDays,
              maxDays: f.maxDays,
              missing: f.missing,
              pending: f.pending,
              renewable: f.renewable,
            ),
          ),
        if (f.marketplace case final marketplace?)
          chip(_marketplaceLabel(marketplace, ref.watch(marketsProvider)), (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: null,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: f.missing,
            pending: f.pending,
            renewable: f.renewable,
          )),
        if (f.minDays != null || f.maxDays != null)
          chip('For sale ${_ageLabel(f.minDays, f.maxDays).toLowerCase()}', (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: null,
            maxDays: null,
            missing: f.missing,
            pending: f.pending,
            renewable: f.renewable,
          )),
        if (f.missing case final missing?)
          chip(_missingLabel(missing), (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: null,
            pending: f.pending,
            renewable: f.renewable,
          )),
        if (f.pending)
          chip('Pending', (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: f.missing,
            pending: false,
            renewable: f.renewable,
          )),
        if (f.renewable)
          chip('Ready to renew', (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: f.missing,
            pending: f.pending,
            renewable: false,
          )),
        TextButton(
          onPressed: () => notifier.narrow(filters: noFilters, tag: null, sort: null),
          child: const Text('Clear filters'),
        ),
      ],
    );
  }
}

class _FiltersDialog extends ConsumerStatefulWidget {
  const _FiltersDialog();

  @override
  ConsumerState<_FiltersDialog> createState() => _FiltersDialogState();
}

class _FiltersDialogState extends ConsumerState<_FiltersDialog> {
  late final _query = ref.read(itemsQueryProvider);
  late final _before = _query.filters;
  late ItemSort? _sort = _query.sort;
  late String? _tag = _query.tag;
  late ItemView? _view = ref.read(itemViewProvider);
  late final _min = TextEditingController(text: centsToInput(_before.minPriceCents));
  late final _max = TextEditingController(text: centsToInput(_before.maxPriceCents));
  late String? _marketplace = _before.marketplace;
  late (int?, int?) _age = (_before.minDays, _before.maxDays);
  late ItemMissing? _missing = _before.missing;
  late bool _pending = _before.pending;
  late bool _renewable = _before.renewable;

  @override
  void dispose() {
    _min.dispose();
    _max.dispose();
    super.dispose();
  }

  /// The chosen tag may come back with another name, or not at all.
  Future<void> _editTags() async {
    Tag? having(List<Tag>? tags, bool Function(Tag) test) => tags?.where(test).firstOrNull;
    final chosen = having(ref.read(tagsProvider).value, (t) => t.name == _tag);
    await showDialog<void>(context: context, builder: (_) => const ManageTagsDialog());
    if (!mounted || chosen == null) return;
    final now = await ref.read(tagsProvider.future);
    if (mounted) setState(() => _tag = having(now, (t) => t.id == chosen.id)?.name);
  }

  @override
  Widget build(BuildContext context) {
    final tags = [for (final tag in ref.watch(tagsProvider).value ?? const <Tag>[]) tag.name];
    final marketplaces = {
      for (final m in ref.watch(marketplacesProvider).value ?? const <Marketplace>[]) m.id,
      if (_marketplace case final m? when m != _nowhere) m,
    };
    return FormDialog<void>(
      title: 'Filters',
      submitLabel: 'Show items',
      onSubmit: () async {
        if (_view case final view? when view != ref.read(itemViewProvider)) {
          await ref.read(itemViewProvider.notifier).choose(view);
        }
        ref
            .read(itemsQueryProvider.notifier)
            .narrow(
              filters: (
                minPriceCents: parseCents(_min.text),
                maxPriceCents: parseCents(_max.text),
                marketplace: _marketplace,
                minDays: _age.$1,
                maxDays: _age.$2,
                missing: _missing,
                pending: _pending,
                renewable: _renewable,
              ),
              tag: _tag,
              sort: _sort,
            );
      },
      children: [
        if (!_query.toFix)
          SegmentedButton<ItemView>(
            showSelectedIcon: false,
            segments: const [
              ButtonSegment(value: ItemView.list, icon: Icon(Icons.view_list_outlined), label: Text('List')),
              ButtonSegment(value: ItemView.grid, icon: Icon(Icons.grid_view_outlined), label: Text('Photos')),
            ],
            selected: {_view ?? (context.isWide ? ItemView.grid : ItemView.list)},
            onSelectionChanged: (v) => setState(() => _view = v.single),
          ),
        DropdownButtonFormField<ItemSort?>(
          isExpanded: true,
          initialValue: _sort,
          decoration: const InputDecoration(labelText: 'Sort by'),
          items: [
            for (final (value, _) in _sorts)
              DropdownMenuItem(
                value: value,
                child: Text(_sortLabel(value, searching: _query.text.isNotEmpty)),
              ),
          ],
          onChanged: (v) => _sort = v,
        ),
        if (tags.isNotEmpty || _tag != null)
          Row(
            spacing: 4,
            children: [
              Expanded(
                child: DropdownButtonFormField<String?>(
                  // A renamed or deleted tag starts the field over.
                  key: ValueKey((tags.join(' '), _tag)),
                  initialValue: _tag,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Tag'),
                  items: [
                    const DropdownMenuItem(child: Text('All tags')),
                    for (final tag in {...tags, ?_tag})
                      DropdownMenuItem(
                        value: tag,
                        child: Text(tag, overflow: TextOverflow.ellipsis),
                      ),
                  ],
                  onChanged: (v) => _tag = v,
                ),
              ),
              IconButton(tooltip: 'Edit tags', icon: const Icon(Icons.edit_outlined), onPressed: _editTags),
            ],
          ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 12,
          children: [
            Expanded(child: MoneyField(_min, 'Price from', currency: defaultCurrency)),
            Expanded(child: MoneyField(_max, 'Price to', currency: defaultCurrency)),
          ],
        ),
        DropdownButtonFormField<String?>(
          isExpanded: true,
          initialValue: _marketplace,
          decoration: const InputDecoration(labelText: 'Listed on'),
          items: [
            const DropdownMenuItem(child: Text('Anywhere or nowhere')),
            for (final m in marketplaces) DropdownMenuItem(value: m, child: Text(ref.watch(marketsProvider).name(m))),
            const DropdownMenuItem(value: _nowhere, child: Text('Not listed anywhere')),
          ],
          onChanged: (v) => _marketplace = v,
        ),
        DropdownButtonFormField<(int?, int?)>(
          isExpanded: true,
          initialValue: _age,
          decoration: const InputDecoration(labelText: 'For sale'),
          items: [
            for (final (days, label) in _ages) DropdownMenuItem(value: days, child: Text(label)),
            // Set by the AI search.
            if (!_ages.any((a) => a.$1 == _age))
              DropdownMenuItem(value: _age, child: Text(_ageLabel(_age.$1, _age.$2))),
          ],
          onChanged: (v) => _age = v!,
        ),
        DropdownButtonFormField<ItemMissing?>(
          isExpanded: true,
          initialValue: _missing,
          decoration: const InputDecoration(labelText: 'Still to do'),
          items: [
            const DropdownMenuItem(child: Text('Show all')),
            for (final m in [
              ItemMissing.photos,
              ItemMissing.betterPhotos,
              ItemMissing.price,
              ItemMissing.description,
              ItemMissing.sku,
            ])
              DropdownMenuItem(value: m, child: Text(_missingLabel(m))),
          ],
          onChanged: (v) => _missing = v,
        ),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const TipTitle(
            'Only pending',
            'Marked as pending on a marketplace: still up, but promised to someone.',
          ),
          value: _pending,
          onChanged: (v) => setState(() => _pending = v),
        ),
        if (_renewable || ref.watch(renewsByHandProvider))
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const TipTitle(
              'Only ready to renew',
              'Old enough to move back up. Facebook offers 20 at a time, the newest first.',
            ),
            value: _renewable,
            onChanged: (v) => setState(() => _renewable = v),
          ),
      ],
    );
  }
}

/// Say what you're looking for. The AI sets the search and filters, which stay visible and editable.
class SmartSearchDialog extends ConsumerStatefulWidget {
  const SmartSearchDialog({super.key, this.initial = ''});
  final String initial;

  @override
  ConsumerState<SmartSearchDialog> createState() => _SmartSearchDialogState();
}

class _SmartSearchDialogState extends ConsumerState<SmartSearchDialog> {
  late final _text = TextEditingController(text: widget.initial);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<void>(
    title: 'Search',
    submitLabel: 'Search',
    onSubmit: () async {
      final found = await ref.read(apiProvider).ai.smartSearch(body: SmartSearchRequest(text: _text.text.trim()));
      if (mounted) ref.read(itemsQueryProvider.notifier).apply(found);
    },
    children: [
      Field(
        _text,
        'What you are looking for',
        required: true,
        autofocus: true,
        hint: 'Blue dresses under \$30',
        help:
            'For example "winter coats that have been up for two months". It sets the filters for you, and you can '
            'change them afterwards.',
      ),
    ],
  );
}
