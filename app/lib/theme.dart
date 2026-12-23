import 'package:material_ui/material_ui.dart';

/// Colors borrowed from the thrift store: price stickers, a sold dot, the green of the rack
/// signs. The stickers carry meaning (item status); everything around them stays quiet.
@immutable
class Stickers extends ThemeExtension<Stickers> {
  const Stickers({
    required this.price,
    required this.onPrice,
    required this.sold,
    required this.onSold,
    required this.idle,
    required this.onIdle,
    required this.live,
    required this.pending,
  });

  /// For sale: the yellow price sticker.
  final Color price;
  final Color onPrice;

  /// Sold: the red dot.
  final Color sold;
  final Color onSold;

  /// Drafts and archived items.
  final Color idle;
  final Color onIdle;

  /// Small status dots.
  final Color live;
  final Color pending;

  static const light = Stickers(
    price: Color(0xFFFFD84A),
    onPrice: Color(0xFF241D00),
    sold: Color(0xFFC9331F),
    onSold: Color(0xFFFFFFFF),
    idle: Color(0xFFE3E8E5),
    onIdle: Color(0xFF46534D),
    live: Color(0xFF1B8A5A),
    pending: Color(0xFFC77700),
  );

  static const dark = Stickers(
    price: Color(0xFFF5CC3C),
    onPrice: Color(0xFF241D00),
    sold: Color(0xFFD9452F),
    onSold: Color(0xFFFFFFFF),
    idle: Color(0xFF323B37),
    onIdle: Color(0xFFC3CDC8),
    live: Color(0xFF4CC38A),
    pending: Color(0xFFF0A940),
  );

  @override
  Stickers copyWith() => this;

  @override
  Stickers lerp(Stickers? other, double t) => t < 0.5 ? this : other ?? this;
}

extension ThemeX on BuildContext {
  ColorScheme get colors => Theme.of(this).colorScheme;
  TextTheme get text => Theme.of(this).textTheme;
  Stickers get stickers => Theme.of(this).extension<Stickers>()!;
  bool get isWide => MediaQuery.sizeOf(this).width >= 900;
}

/// Prices: a little narrower and heavier than text, digits aligned.
const priceStyle = TextStyle(
  fontWeight: FontWeight.w700,
  fontVariations: [FontVariation('wdth', 88)],
  fontFeatures: [FontFeature.tabularFigures()],
);

ThemeData buildTheme(Brightness brightness) {
  final dark = brightness == Brightness.dark;
  final colors = dark
      ? const ColorScheme.dark(
          primary: Color(0xFF6FD3A4),
          onPrimary: Color(0xFF00301D),
          primaryContainer: Color(0xFF17402F),
          onPrimaryContainer: Color(0xFFC4F0DA),
          secondary: Color(0xFFB3C4BB),
          onSecondary: Color(0xFF1F2B25),
          secondaryContainer: Color(0xFF24352D),
          onSecondaryContainer: Color(0xFFD7E6DE),
          error: Color(0xFFFFB4A6),
          onError: Color(0xFF5F1205),
          errorContainer: Color(0xFF5A1D12),
          onErrorContainer: Color(0xFFFFDAD3),
          surface: Color(0xFF111614),
          onSurface: Color(0xFFE4EAE7),
          onSurfaceVariant: Color(0xFFA3B0AA),
          surfaceContainerLowest: Color(0xFF1A211E),
          surfaceContainerLow: Color(0xFF1A211E),
          surfaceContainer: Color(0xFF1F2724),
          surfaceContainerHigh: Color(0xFF252E2A),
          surfaceContainerHighest: Color(0xFF2C3632),
          outline: Color(0xFF6C7A73),
          outlineVariant: Color(0xFF2F3A35),
        )
      : const ColorScheme.light(
          primary: Color(0xFF0B6644),
          onPrimary: Color(0xFFFFFFFF),
          primaryContainer: Color(0xFFD5EBDF),
          onPrimaryContainer: Color(0xFF06402A),
          secondary: Color(0xFF4A5C53),
          onSecondary: Color(0xFFFFFFFF),
          secondaryContainer: Color(0xFFDDE9E3),
          onSecondaryContainer: Color(0xFF17352A),
          error: Color(0xFFB3261E),
          onError: Color(0xFFFFFFFF),
          errorContainer: Color(0xFFFBE3DF),
          onErrorContainer: Color(0xFF6B1409),
          surface: Color(0xFFF1F4F2),
          onSurface: Color(0xFF17211C),
          onSurfaceVariant: Color(0xFF57655E),
          surfaceContainerLowest: Color(0xFFFFFFFF),
          surfaceContainerLow: Color(0xFFFFFFFF),
          surfaceContainer: Color(0xFFFFFFFF),
          surfaceContainerHigh: Color(0xFFFFFFFF),
          surfaceContainerHighest: Color(0xFFE5EAE7),
          outline: Color(0xFF85928C),
          outlineVariant: Color(0xFFD6DEDA),
        );

  // Component themes need complete styles: text theme sizes are only filled in by Theme.of.
  final barTitle = TextStyle(
    fontFamily: 'Archivo',
    fontSize: 22,
    height: 1.25,
    fontWeight: FontWeight.w700,
    letterSpacing: -0.3,
    color: colors.onSurface,
  );

  final base = ThemeData(colorScheme: colors, fontFamily: 'Archivo');
  final text = base.textTheme.copyWith(
    headlineMedium: base.textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.5),
    headlineSmall: base.textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.3),
    titleLarge: base.textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w700, letterSpacing: -0.2),
    titleMedium: base.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600, letterSpacing: 0),
    bodyLarge: base.textTheme.bodyLarge?.copyWith(letterSpacing: 0),
    bodyMedium: base.textTheme.bodyMedium?.copyWith(letterSpacing: 0, height: 1.45),
    bodySmall: base.textTheme.bodySmall?.copyWith(letterSpacing: 0, color: colors.onSurfaceVariant),
    labelLarge: base.textTheme.labelLarge?.copyWith(fontWeight: FontWeight.w600, letterSpacing: 0),
  );
  const buttonShape = RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(8)));
  const buttonPadding = EdgeInsets.symmetric(horizontal: 18, vertical: 14);

  return base.copyWith(
    textTheme: text,
    scaffoldBackgroundColor: colors.surface,
    extensions: [dark ? Stickers.dark : Stickers.light],
    appBarTheme: AppBarTheme(
      backgroundColor: colors.surface,
      surfaceTintColor: Colors.transparent,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: barTitle,
    ),
    cardTheme: CardThemeData(
      elevation: 0,
      margin: EdgeInsets.zero,
      color: colors.surfaceContainerLowest,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: colors.outlineVariant),
      ),
    ),
    dividerTheme: DividerThemeData(color: colors.outlineVariant, space: 1, thickness: 1),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(shape: buttonShape, padding: buttonPadding, minimumSize: const Size(48, 48)),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        shape: buttonShape,
        padding: buttonPadding,
        minimumSize: const Size(48, 48),
        side: BorderSide(color: colors.outlineVariant),
        backgroundColor: colors.surfaceContainerLowest,
        foregroundColor: colors.onSurface,
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(shape: buttonShape, minimumSize: const Size(48, 44)),
    ),
    floatingActionButtonTheme: FloatingActionButtonThemeData(
      backgroundColor: colors.primary,
      foregroundColor: colors.onPrimary,
      elevation: 2,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ),
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: colors.surfaceContainerLowest,
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(8)),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(8),
        borderSide: BorderSide(color: colors.outline.withValues(alpha: 0.6)),
      ),
    ),
    chipTheme: ChipThemeData(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      side: BorderSide(color: colors.outlineVariant),
      backgroundColor: colors.surfaceContainerLowest,
      selectedColor: colors.primaryContainer,
      showCheckmark: false,
      labelStyle: TextStyle(fontFamily: 'Archivo', fontSize: 14, fontWeight: FontWeight.w600, color: colors.onSurface),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: colors.surfaceContainerLowest,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
      titleTextStyle: barTitle,
    ),
    snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating, width: 480),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: colors.surfaceContainerLowest,
      surfaceTintColor: Colors.transparent,
      indicatorColor: colors.primaryContainer,
      height: 68,
    ),
    listTileTheme: const ListTileThemeData(contentPadding: EdgeInsets.symmetric(horizontal: 16)),
  );
}
