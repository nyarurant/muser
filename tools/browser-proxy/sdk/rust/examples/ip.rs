fn main() -> Result<(), museproxy::Error> {
    let client = museproxy::blocking_client_builder(None)?.build()?;
    let r = client.get("https://api.ipify.org?format=json").send()?;
    println!("reqwest {} {}", r.status().as_u16(), r.text()?);
    Ok(())
}
