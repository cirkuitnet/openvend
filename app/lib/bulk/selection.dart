import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/data.dart';

/// The items someone ticked, or everything a search finds minus the ones they unticked.
class Selection {
  const Selection._(this._all, this._ids, {this.similar = false});
  const Selection.none() : this._(null, const {});
  Selection.one(String id) : this._(null, {id});
  const Selection.all(ItemsQuery query, {bool similar = false}) : this._(query, const {}, similar: similar);

  final ItemsQuery? _all;

  /// The ticked ones, or with [_all] the unticked ones.
  final Set<String> _ids;

  /// The search found only similar spellings.
  final bool similar;

  bool has(String id) => _all == null ? _ids.contains(id) : !_ids.contains(id);

  /// How many there are, when the search finds [total].
  int count(int total) => _all == null ? _ids.length : total - _ids.length;

  Selection toggle(String id) =>
      Selection._(_all, _ids.contains(id) ? ({..._ids}..remove(id)) : {..._ids, id}, similar: similar);

  ItemSelection toRequest() => switch (_all) {
    null => ItemSelection(ids: [..._ids]),
    final query => ItemSelection(query: query.toRequest(), similar: similar ? true : null, except: [..._ids]),
  };
}

/// Null while nobody is selecting. Another search starts over.
class SelectionNotifier extends Notifier<Selection?> {
  @override
  Selection? build() {
    ref.watch(itemsQueryProvider);
    return null;
  }

  /// Start with nothing ticked.
  void start() => state = const Selection.none();

  void toggle(String id) {
    final next = state?.toggle(id) ?? Selection.one(id);
    final total = ref.read(itemsProvider(ref.read(itemsQueryProvider))).value?.total;
    // Without anything ticked, the search comes back.
    state = next.count(total ?? 1) == 0 ? null : next;
  }

  void all() {
    final query = ref.read(itemsQueryProvider);
    state = Selection.all(query, similar: ref.read(itemsProvider(query)).value?.similar ?? false);
  }

  void clear() => state = null;
}

final selectionProvider = NotifierProvider.autoDispose<SelectionNotifier, Selection?>(SelectionNotifier.new);

/// How many are selected.
final selectedCountProvider = Provider.autoDispose<int>((ref) {
  final total = ref.watch(itemsProvider(ref.watch(itemsQueryProvider)).select((page) => page.value?.total));
  return ref.watch(selectionProvider)?.count(total ?? 0) ?? 0;
});

/// What the actions would do with a selection.
final selectionSummaryProvider = FutureProvider.autoDispose.family<SelectionSummary, Selection>(
  (ref, selection) =>
      ref.watch(apiProvider).bulk.summarizeItems(body: SummarizeItemsRequest(selection: selection.toRequest())),
);
