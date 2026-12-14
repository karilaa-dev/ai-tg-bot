use fframes::{
    AudioMap, Duration, FFramesContext, Frame, RenderOptions, Svgr, Video, animation::Easing,
};

struct Clip;

impl Video for Clip {
    const WIDTH: usize = 1280;
    const HEIGHT: usize = 720;
    const FPS: usize = 30;

    fn duration(&self) -> Duration<'_> {
        Duration::Seconds(3.0)
    }

    fn audio(&self) -> AudioMap<'_> {
        AudioMap::none()
    }

    fn render_frame<'a>(&'a self, frame: Frame, ctx: &FFramesContext<'a, '_>) -> Svgr<'a> {
        let x = frame.animate(&fframes::timeline!(
            at 0.0 => 1.5, animate 120.0_f32 => 1160.0, Easing::EaseInOut,
            at 1.5 => 3.0, animate 1160.0 => 120.0, Easing::EaseInOut,
        ));
        fframes::svgr!(
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"
                 width={ctx.current_video_size.width} height={ctx.current_video_size.height}>
                <rect width="1280" height="720" fill="#132437" />
                <text x="120" y="300" font-family="DejaVu Sans" font-size="76" fill="#fff">
                    "Motion study"
                </text>
                <path d="M120 440H1160" stroke="#526477" stroke-width="6" />
                <circle cx={x} cy="440" r="40" fill="#ffbc5a" />
            </svg>
        )
    }
}

fn main() -> std::process::ExitCode {
    let options = RenderOptions {
        load_system_fonts: true,
        ..Default::default()
    };
    fframes::cli::new(&Clip, options).run()
}
